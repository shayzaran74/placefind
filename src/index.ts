import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import compression from 'compression';
import rateLimit from 'express-rate-limit';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import mongoose from 'mongoose';
import { config } from './config';
import venueRoutes from './routes/venue.routes';
import photoRoutes from './routes/photo.routes';
import { Venue } from './models/Venue';
import { ApiError, errorHandler, notFoundHandler, asyncHandler } from './middleware/error';
import { requestLogger } from './middleware/logger';
import { basicAuth } from './middleware/auth';
import { getQueueStats, closeQueue } from './queue/scrape.queue';
import { closeRedis } from './queue/connection';
import { GooglePlacesService } from './services/googlePlaces.service';
import { providerStatus } from './providers';
import { scoreLead } from './services/leadScore';
import { repairStoredVenues } from './services/repair';
import { scheduleRetention } from './services/retention';
import { ImageService } from './services/image.service';

const app = express();

app.set('trust proxy', 1);
app.use(
  helmet({
    crossOriginResourcePolicy: false,
    contentSecurityPolicy: {
      directives: {
        // Venue photos are hot-linked from arbitrary hosts when conversion fails.
        'img-src': ["'self'", 'data:', 'http:', 'https:'],
        'style-src': ["'self'"],
        'font-src': ["'self'"],
        // TLS is the proxy's job; upgrading here breaks plain-HTTP access.
        'upgrade-insecure-requests': null,
      },
    },
  })
);

const corsOrigins = config.corsOrigin.split(',').map((o) => o.trim()).filter(Boolean);
const corsWildcard = corsOrigins.includes('*');

if (corsOrigins.length) {
  // A wildcard never carries credentials: together they would let any website
  // the operator visits read this API with their saved login.
  app.use(cors({ origin: corsWildcard ? '*' : corsOrigins, credentials: !corsWildcard }));
}
app.use(compression());
app.use(express.json({ limit: '1mb' }));
app.use(requestLogger);

// Serve converted WebP assets with a long-lived cache (hashed filenames) - public access
app.use(
  '/uploads/images',
  express.static(config.uploadsDir, { maxAge: '30d', immutable: true, fallthrough: true })
);

// Only rejected logins count, so password guessing stalls and the panel does not.
app.use(
  rateLimit({
    windowMs: 15 * 60_000,
    max: 30,
    skipSuccessfulRequests: true,
    requestWasSuccessful: (_req, res) => res.statusCode !== 401,
    message: { status: 'error', message: 'Too many failed logins, try again later.' },
  })
);

// Username/password gate in front of everything but /health and static media.
app.use(basicAuth);

// Browsers attach cached Basic credentials to requests other sites trigger.
app.use((req, _res, next) => {
  const safe = ['GET', 'HEAD', 'OPTIONS'].includes(req.method);
  const crossSite = req.headers['sec-fetch-site'] === 'cross-site';
  if (!safe && crossSite && !corsOrigins.includes(String(req.headers.origin))) {
    next(new ApiError(403, 'Cross-site requests are not allowed'));
    return;
  }
  next();
});

// Serve the static dashboard. Cloudflare lets browsers keep scripts for hours,
// so each release needs new asset addresses or old code meets the new page.
const publicDir = path.join(__dirname, '../public');
const indexHtml = fs
  .readFileSync(path.join(publicDir, 'index.html'), 'utf8')
  .replace(/"\/(app\.(?:js|css))"/g, (_match, file: string) => {
    const hash = crypto.createHash('sha1').update(fs.readFileSync(path.join(publicDir, file))).digest('hex');
    return `"/${file}?v=${hash.slice(0, 10)}"`;
  });
app.get(['/', '/index.html'], (_req, res) => {
  res.set('Cache-Control', 'no-cache').type('html').send(indexHtml);
});
// After Cloudflare's browser check and our password prompt, the browser can
// repeat the check's form POST here instead of asking for the page.
app.post(['/', '/index.html'], (_req, res) => res.redirect(303, '/'));
app.use(express.static(publicDir, { index: false }));

// Throttle the API surface only; static assets stay unmetered.
app.use(
  '/api',
  rateLimit({
    windowMs: config.rateLimitWindowMs,
    max: config.rateLimitMax,
    standardHeaders: true,
    legacyHeaders: false,
    message: { status: 'error', message: 'Too many requests, please slow down.' },
  })
);

app.use('/api/v1/venues', venueRoutes);
app.use('/api/v1/photos', photoRoutes);

// Public probe: up or not, nothing about the internals.
app.get('/health', (_req, res) => {
  const ok = mongoose.connection.readyState === 1;
  res.status(ok ? 200 : 503).json({ status: ok ? 'ok' : 'degraded' });
});

app.get(
  '/api/v1/status',
  asyncHandler(async (_req, res) => {
    const queue = await getQueueStats();
    res.json({
      status: 'success',
      environment: config.env,
      mongo_state: mongoose.connection.readyState === 1 ? 'connected' : 'disconnected',
      redis_state: queue.available ? 'connected' : 'unavailable',
      google_places: GooglePlacesService.isLive ? 'live' : 'no API key (not required)',
      unsplash: Boolean(config.unsplashAccessKey),
      providers: providerStatus(),
      queue,
      image_pipeline: { ...ImageService.storageStats(), webp_quality: config.webpQuality },
      timestamp: new Date().toISOString(),
    });
  })
);

// API surface descriptor - useful for integrators and smoke tests.
app.get('/api/v1', (_req, res) => {
  res.json({
    name: 'PlaceFind SaaS API',
    version: '1.2.0',
    endpoints: {
      'POST /api/v1/venues/search': 'GEO or text scan via the provider chain; queues enrichment jobs',
      'POST /api/v1/venues/ingest': 'Ingest venues from supplied URLs; crawls the menu and audits the site',
      'GET  /api/v1/venues': 'Filtered, paginated venue list',
      'GET  /api/v1/venues/nearby': '2dsphere $near radius query',
      'POST /api/v1/venues/within': '2dsphere $geoWithin bbox/polygon query',
      'GET  /api/v1/venues/stats': 'Market & pipeline aggregates',
      'GET  /api/v1/venues/export': 'Bulk export (json|xml|csv|menu_csv)',
      'GET  /api/v1/venues/menu-items': 'Price comparison for a product across menus (?q=)',
      'POST /api/v1/venues/bulk': 'refresh | delete | crm_status for a list of ids',
      'GET  /api/v1/venues/jobs': 'Recent jobs, or the ones named in ?ids=',
      'GET  /api/v1/venues/jobs/:jobId': 'Enrichment job status',
      'GET  /api/v1/venues/:id': 'Single venue',
      'GET  /api/v1/venues/:id/export': 'Single venue export (json|xml|csv|menu_csv)',
      'POST /api/v1/venues/:id/refresh': 'Re-run the enrichment pipeline',
      'PATCH /api/v1/venues/:id': 'Correct contact data; set CRM status, notes, tags',
      'DELETE /api/v1/venues/:id': 'Delete a venue',
      'POST /api/v1/photos/unsplash': 'Free stock photos, served by Unsplash',
      'POST /api/v1/photos/unsplash/download': 'Report a chosen photo to Unsplash',
      'GET  /api/v1/status': 'Provider, queue and storage status',
    },
  });
});

app.use(notFoundHandler);
app.use(errorHandler);

async function connectMongoDB(): Promise<void> {
  console.log('[MongoDB] Connecting...');
  await mongoose.connect(config.mongoUri, { serverSelectionTimeoutMS: 8000 });
  console.log('[MongoDB] Connected successfully.');

  // Ensure the 2dsphere and filter indexes exist before serving traffic.
  await Venue.syncIndexes();
  console.log('[MongoDB] Indexes synchronised (2dsphere ready).');

  // Venues stored before lead scoring existed would otherwise sort last forever.
  const unscored = await Venue.find({ 'lead.score': { $exists: false } })
    .select('contacts digital_presence user_ratings_total')
    .lean();
  if (unscored.length) {
    await Venue.bulkWrite(
      unscored.map((venue) => ({
        updateOne: {
          filter: { _id: venue._id },
          update: { $set: { lead: scoreLead(venue as any) } },
          timestamps: false,
        },
      }))
    );
    console.log(`[MongoDB] Scored ${unscored.length} existing venues.`);
  }

  const repaired = await repairStoredVenues();
  if (repaired) console.log(`[MongoDB] Repaired ${repaired} stored venues.`);
}

async function bootstrap(): Promise<void> {
  try {
    if (config.authEnabled && !config.authPassword) {
      throw new Error('AUTH_PASSWORD is not set. Set it, or disable the gate with AUTH_ENABLED=false.');
    }

    await connectMongoDB();
    scheduleRetention();

    const server = app.listen(config.port, () => {
      console.log(`🚀 [PlaceFind SaaS] Dashboard running at http://localhost:${config.port}`);
      console.log(`📁 WebP assets served from ${config.uploadsDir}`);
      const status = providerStatus();
      const configured = status.available
        .filter((entry) => entry.configured)
        .map((entry) => entry.provider);
      console.log(`🔎 Place provider: ${status.active} (fallbacks: ${status.fallbacks.join(', ') || 'none'})`);
      console.log(`   Configured providers: ${configured.join(', ') || 'none'}`);
    });

    const shutdown = async (signal: string): Promise<void> => {
      console.log(`\n[Shutdown] ${signal} received, closing gracefully...`);
      server.close();
      await closeQueue();
      await closeRedis();
      await mongoose.disconnect();
      process.exit(0);
    };

    process.on('SIGTERM', () => void shutdown('SIGTERM'));
    process.on('SIGINT', () => void shutdown('SIGINT'));
  } catch (error: any) {
    console.error(`❌ [Bootstrap Error] ${error.message}`);
    process.exit(1);
  }
}

/** Settles once the database is connected and the port is bound. */
const ready = bootstrap();

export { app, ready };
