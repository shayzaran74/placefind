import crypto from 'crypto';
import { Request, Response } from 'express';
import mongoose, { FilterQuery } from 'mongoose';
import { Job } from 'bullmq';
import { Venue, IVenueDocument, CRM_STATUSES } from '../models/Venue';
import { Scan } from '../models/Scan';
import { areaRadius, planCells } from '../services/scanPlan';
import { searchPlaces, providerStatus, getProvider } from '../providers';
import { EnrichmentService } from '../services/enrichment.service';
import { ExporterService, ExportFormat, EXPORT_FORMATS } from '../services/exporter.service';
import { ScraperService } from '../services/scraper.service';
import { ScannerService } from '../services/scanner.service';
import { isOptedOut, mergeContactSources, PHONE_PATTERNS, PHONE_TYPES, PhoneType } from '../services/contactPolicy';
import { retentionStats, retentionUntil } from '../services/retention';
import { scoreLead } from '../services/leadScore';
import { turkishPattern } from '../services/textMatch';
import { isForbiddenHostname } from '../services/netGuard';
import { GeocoderService } from '../services/geocoder.service';
import { ImageService } from '../services/image.service';
import {
  enqueueScrape,
  enqueueDiscovery,
  removeScanSearches,
  findJob,
  getDiscoverQueue,
  getScrapeQueue,
  getQueueStats,
  isDiscoverJob,
} from '../queue/scrape.queue';
import { ApiError, asyncHandler } from '../middleware/error';
import { IGooglePlaceRaw } from '../services/googlePlaces.service';

const MAX_EXPORT = 5000;
const MAX_INGEST_URLS = 25;

/**
 * Stable id for a venue we know only by URL.
 *
 * Derived from the origin plus path so the same menu ingested twice updates one
 * row instead of forking a duplicate, and so the id survives tracking query
 * strings a QR code might carry (`?utm_source=qr`).
 */
export function urlPlaceId(url: URL): string {
  const key = `${url.origin}${url.pathname.replace(/\/+$/, '')}`.toLowerCase();
  return `web_${crypto.createHash('sha1').update(key).digest('hex').slice(0, 20)}`;
}

/**
 * Provisional name until the page states its own. The hostname is what the
 * operator recognises in the job list; the scan replaces it.
 */
function hostLabel(url: URL): string {
  return url.hostname.replace(/^www\./i, '');
}

/** Accepts "example.com/menu" as readily as a full URL. */
export function parseIngestUrl(raw: unknown): URL {
  const text = String(raw ?? '').trim();
  if (!text) throw new ApiError(400, 'A menu or website URL is required');

  let candidate: URL;
  try {
    candidate = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    throw new ApiError(400, `"${text}" is not a valid URL`);
  }

  if (candidate.protocol !== 'http:' && candidate.protocol !== 'https:') {
    throw new ApiError(400, `Only http(s) URLs can be ingested, got "${candidate.protocol}"`);
  }
  if (isForbiddenHostname(candidate.hostname)) {
    throw new ApiError(400, `"${text}" is not a public web address`);
  }

  return candidate;
}

function num(value: unknown, fallback: number): number {
  const parsed = typeof value === 'number' ? value : parseFloat(String(value ?? ''));
  return Number.isFinite(parsed) ? parsed : fallback;
}

function bool(value: unknown): boolean | undefined {
  if (value === undefined || value === '' || value === 'all') return undefined;
  return ['1', 'true', 'yes'].includes(String(value).toLowerCase());
}

/** Builds a Mongo filter from the dashboard's query parameters. */
function buildFilter(query: Record<string, any>): FilterQuery<IVenueDocument> {
  const filter: FilterQuery<IVenueDocument> = {};

  if (query.city) filter['address.city'] = new RegExp(`^${turkishPattern(String(query.city))}`, 'i');
  if (query.district) filter['address.district'] = new RegExp(`^${turkishPattern(String(query.district))}`, 'i');
  if (query.type) filter.primary_type = String(query.type);
  if (query.provider) filter['digital_presence.qr_menu_provider'] = String(query.provider);
  if (query.source) filter.data_source = String(query.source);
  if (query.provider_name) filter.provider = String(query.provider_name);
  if (query.status) filter['enrichment.status'] = String(query.status);

  const hasQrMenu = bool(query.has_qr_menu);
  if (hasQrMenu !== undefined) filter['digital_presence.has_qr_menu'] = hasQrMenu;

  const hasWebsite = bool(query.has_website);
  if (hasWebsite !== undefined) filter['digital_presence.has_website'] = hasWebsite;

  const hasOrdering = bool(query.supports_online_ordering);
  if (hasOrdering !== undefined) filter['digital_presence.supports_online_ordering'] = hasOrdering;

  const hasEmail = bool(query.has_email);
  if (hasEmail === true) filter['contacts.emails.0'] = { $exists: true };
  if (hasEmail === false) filter['contacts.emails.0'] = { $exists: false };

  const hasPhone = bool(query.has_phone);
  if (hasPhone !== undefined) filter['contacts.phone_numbers.0'] = { $exists: hasPhone };

  const hasMenu = bool(query.has_menu);
  if (hasMenu !== undefined) filter['menu.categories.0'] = { $exists: hasMenu };

  if (query.ids) filter._id = { $in: objectIds(query.ids) };
  if (query.tag) filter['crm.tags'] = String(query.tag);
  if (query.min_lead_score) filter['lead.score'] = { $gte: num(query.min_lead_score, 0) };
  const type = query.phone_type as PhoneType | undefined;
  if (type) {
    if (!PHONE_TYPES.includes(type)) throw new ApiError(400, `phone_type must be one of ${PHONE_TYPES.join(', ')}`);
    filter['contacts.phone_numbers'] = PHONE_PATTERNS[type];
  }

  if (bool(query.contactable)) filter['crm.status'] = { $ne: 'do_not_contact' };
  // Venues stored before the pipeline existed carry no status: they are new.
  if (query.crm_status) {
    filter['crm.status'] = query.crm_status === 'new' ? { $in: ['new', null] } : String(query.crm_status);
  }

  if (query.min_rating) filter.rating = { $gte: num(query.min_rating, 0) };
  if (query.q) filter.name = new RegExp(turkishPattern(String(query.q)), 'i');

  return filter;
}

const CONTENT_TYPES: Record<ExportFormat, string> = {
  json: 'application/json',
  xml: 'application/xml',
  csv: 'text/csv',
  menu_csv: 'text/csv',
};

function parseFormat(raw: unknown): ExportFormat {
  const format = String(raw || 'json').toLowerCase() as ExportFormat;
  if (!EXPORT_FORMATS.includes(format)) {
    throw new ApiError(400, `Unsupported format "${format}". Use ${EXPORT_FORMATS.join(', ')}.`);
  }
  return format;
}

function sendExport(res: Response, venues: IVenueDocument[], format: ExportFormat, filename: string): void {
  const body = {
    json: () => ExporterService.manyToJSON(venues),
    xml: () => ExporterService.manyToXML(venues),
    csv: () => ExporterService.manyToCSV(venues),
    menu_csv: () => ExporterService.manyToMenuCSV(venues),
  }[format]();
  const name = format === 'menu_csv' ? `${filename}_menu.csv` : `${filename}.${format}`;

  res.header('Content-Type', `${CONTENT_TYPES[format]}; charset=utf-8`);
  res.header('Content-Disposition', `attachment; filename="${name}"`);
  res.send(body);
}

/** Replaces the full menu with counts and a cover image, for list screens. */
function toSummary(venue: any): any {
  const categories: any[] = venue.menu?.categories || [];
  const items = categories.flatMap((category) => category.items || []);
  const withImage = items.find((item) => item.webp_image_url || item.original_image_url);
  const { categories: _omitted, ...menu } = venue.menu || {};
  return {
    ...venue,
    menu: { ...menu, category_count: categories.length, item_count: items.length },
    cover_image:
      venue.photos?.[0]?.webp_image_url || withImage?.webp_image_url || withImage?.original_image_url,
  };
}

function scanView({ cells, area: _area, ...scan }: any): any {
  return { ...scan, cell_count: cells.length };
}

async function describeJob(job: Job): Promise<Record<string, any>> {
  const discovery = isDiscoverJob(job.data);
  return {
    id: job.id,
    kind: discovery ? 'discovery' : 'enrichment',
    label: discovery
      ? job.data.query || job.data.keyword || 'restaurant cafe'
      : job.data.place?.name,
    state: await job.getState(),
    result: job.returnvalue ?? undefined,
    failed_reason: job.failedReason,
    created_on: job.timestamp,
    processed_on: job.processedOn,
    finished_on: job.finishedOn,
  };
}

function objectIds(raw: unknown): mongoose.Types.ObjectId[] {
  const ids = (Array.isArray(raw) ? raw : String(raw).split(',')).map(String).filter(Boolean);
  if (ids.length > 500) throw new ApiError(400, 'At most 500 ids per request');
  if (ids.some((id) => !mongoose.isValidObjectId(id))) throw new ApiError(400, 'Invalid venue id');
  return ids.map((id) => new mongoose.Types.ObjectId(id));
}

function textList(raw: unknown, field: string, max = 20): string[] {
  if (!Array.isArray(raw)) throw new ApiError(400, `${field} must be an array`);
  return Array.from(new Set(raw.map((v) => String(v).trim().slice(0, 200)).filter(Boolean))).slice(0, max);
}

/** Queues a re-run for a stored venue; null when Redis is unavailable. */
async function queueRefresh(venue: IVenueDocument, includePhotos: boolean): Promise<string | null> {
  const jobId = await enqueueScrape({
    ...refreshInput(venue),
    source: venue.data_source,
    provider: venue.provider,
    force: true,
    includePhotos,
  });
  if (jobId) {
    await Venue.updateOne(
      { _id: venue._id },
      { $set: { 'enrichment.status': 'queued', 'enrichment.last_job_id': jobId } }
    );
  }
  return jobId;
}

function refreshInput(venue: IVenueDocument): { place: IGooglePlaceRaw; preferScannedName: boolean } {
  const coordinates = venue.location?.coordinates;
  const website = venue.contacts?.website_url;
  let host = '';
  try {
    host = website ? hostLabel(new URL(website)) : '';
  } catch {
    // Providers occasionally store malformed websites.
  }
  return {
    place: {
      place_id: venue.google_place_id,
      name: venue.name,
      // A URL-ingested venue may have no coordinates yet; the re-run reads them
      // off the page again rather than seeding the pipeline with a fake point.
      geometry:
        coordinates?.length === 2
          ? { location: { lat: coordinates[1], lng: coordinates[0] } }
          : undefined,
      website,
    },
    // Still named after its hostname: the first scan never found a real name.
    preferScannedName: venue.name === host,
  };
}

/** Deleting an opted-out venue would let the next scan bring it back as a fresh lead. */
const NOT_OPTED_OUT = { 'crm.status': { $ne: 'do_not_contact' } };

export class VenueController {
  /**
   * POST /api/v1/venues/scans { keywords[], place | lat+lng, radius, coverage }
   * Searches every topic across an area. radius 0 means the place's whole
   * outline; coverage "full" splits the area so no cell exceeds what one Maps
   * search can return.
   */
  public static startScan = asyncHandler(async (req: Request, res: Response) => {
    const body = req.body || {};
    const keywords = textList(body.keywords, 'keywords', 60).filter((word) => word.length >= 2);
    if (!keywords.length) throw new ApiError(400, 'En az bir konu seçin.');
    const place = String(body.place || '').trim().slice(0, 200);
    const provider = body.provider ? String(body.provider) : undefined;
    if (provider && !getProvider(provider)?.isConfigured()) {
      throw new ApiError(400, 'Bu veri kaynağı ayarlanmamış. "Otomatik" seçin.');
    }

    // "Çankaya" as the topic makes Google open the district, not list venues.
    const fold = (text: string): string => text.toLocaleLowerCase('tr').replace(/\s+/g, ' ').trim();
    const placeNames = place.split(/[,/]/).map(fold);
    const misplaced = keywords.find((word) => placeNames.includes(fold(word)));
    if (misplaced) throw new ApiError(400, `"${misplaced}" bir yer adı. Konu olarak ne aradığınızı yazın: kafe, pideci, burger.`);

    let centre = { lat: num(body.lat, NaN), lng: num(body.lng, NaN) };
    let area: Awaited<ReturnType<typeof GeocoderService.locateArea>>;
    if (place) {
      area = await GeocoderService.locateArea(place).catch(() => {
        throw new ApiError(503, 'Harita servisine ulaşılamadı. Birazdan yeniden deneyin.');
      });
      if (!area) throw new ApiError(400, `"${place}" haritada bulunamadı.`);
      centre = { lat: area.lat, lng: area.lng };
    }
    if (!(Math.abs(centre.lat) <= 90 && Math.abs(centre.lng) <= 180)) {
      throw new ApiError(400, 'Bir yer adı ya da geçerli koordinat girin.');
    }

    const whole = num(body.radius, 2000) === 0;
    if (whole && !area?.area) throw new ApiError(400, 'Bu yerin sınırı bilinmiyor. Bir yarıçap seçin.');
    const radius = whole ? areaRadius(area!.area!, centre) : Math.min(50000, Math.max(100, num(body.radius, 2000)));
    if (radius > 80000) throw new ApiError(400, 'Bu bölge çok büyük. İl yerine ilçe yazın.');
    const full = body.coverage === 'full' || whole;
    const cells = full ? planCells(centre, radius, area?.area) : [{ ...centre, radius }];

    if (!(await getQueueStats()).available) throw new ApiError(503, 'Kuyruk kapalı, tarama başlatılamadı.');
    if (await Scan.exists({ status: 'running' })) {
      throw new ApiError(409, 'Süren bir tarama var. Bitmesini bekleyin ya da İşler ekranından durdurun.');
    }

    const scan = await Scan.create({
      label: place || String(body.label || '').slice(0, 200) || `${centre.lat.toFixed(4)}, ${centre.lng.toFixed(4)}`,
      keywords,
      centre: { ...centre, radius },
      area: area?.area,
      cells: cells.map((cell) => ({ ...cell, done: 0, hits: 0 })),
      total: keywords.length * cells.length,
    });
    const maxResults = full ? 120 : Math.min(120, Math.max(1, Math.trunc(num(body.max_results, 40))));

    // Topic by topic, so empty cells show themselves early and are skipped.
    for (const keyword of keywords) {
      for (let cell = 0; cell < cells.length; cell++) {
        await enqueueDiscovery({
          ...cells[cell],
          keyword,
          // The district's name steers Google where the map view alone does not.
          query: place && !full ? `${keyword} ${place}` : keyword,
          maxResults,
          provider,
          force: Boolean(body.force),
          includePhotos: Boolean(body.include_photos),
          scanId: String(scan._id),
          cell,
        });
      }
    }
    res.status(202).json({ status: 'accepted', data: scanView(scan.toObject()) });
  });

  /** GET /api/v1/venues/scans - most recent first. */
  public static listScans = asyncHandler(async (_req: Request, res: Response) => {
    const scans = await Scan.find().select('-area').sort({ created_at: -1 }).limit(10).lean();
    res.json({ status: 'success', data: scans.map(scanView) });
  });

  /** POST /api/v1/venues/scans/:id/cancel - keeps everything found so far. */
  public static cancelScan = asyncHandler(async (req: Request, res: Response) => {
    if (!mongoose.isValidObjectId(req.params.id)) throw new ApiError(400, 'Invalid scan id');
    const scan = await Scan.findOneAndUpdate(
      { _id: req.params.id, status: 'running' },
      { $set: { status: 'cancelled', finished_at: new Date() } },
      { new: true }
    ).lean();
    if (!scan) throw new ApiError(404, 'Süren böyle bir tarama yok.');
    await removeScanSearches(String(scan._id));
    res.json({ status: 'success', data: scanView(scan) });
  });

  /**
   * POST /api/v1/venues/search
   * GEO or city/keyword scan. Dispatches enrichment to the Redis worker queue
   * when available, otherwise processes inline.
   */
  public static searchAndEnrichVenues = asyncHandler(async (req: Request, res: Response) => {
    const {
      lat,
      lng,
      radius,
      keyword,
      city,
      query,
      provider,
      max_results,
      async: asyncMode,
      force,
      include_photos,
    } = req.body || {};

    const hasPoint = lat !== undefined && lng !== undefined;
    // A place name needs its own centre: scrapers drop results outside the
    // radius, so a default point would discard every hit in another city.
    const centre =
      !hasPoint && city ? await GeocoderService.geocode({ address: String(city) }) : undefined;
    if (!hasPoint && city && !centre) throw new ApiError(400, `"${city}" haritada bulunamadı.`);

    const latitude = centre?.lat ?? num(lat, 40.9876);
    const longitude = centre?.lng ?? num(lng, 29.0234);
    const anywhere = !hasPoint && !centre && Boolean(query);
    const rad = Math.min(Math.max(num(radius, 2000), 1), 50000);

    if (latitude < -90 || latitude > 90) throw new ApiError(400, 'lat must be between -90 and 90');
    if (longitude < -180 || longitude > 180) throw new ApiError(400, 'lng must be between -180 and 180');

    // A free-text query (or a city without coordinates) drives a text search.
    const textQuery = query || (city && !hasPoint ? `${keyword || 'restaurant cafe'} ${city}` : undefined);
    const maxResults = Math.min(120, Math.max(1, Math.trunc(num(max_results, 20))));
    const useQueue = asyncMode !== false;

    // Discovery runs in the worker: only that image ships Chromium, and a Maps
    // scrape takes ~30s, which must not block an HTTP request.
    if (useQueue) {
      const discoveryJobId = await enqueueDiscovery({
        lat: latitude,
        lng: longitude,
        radius: rad,
        keyword,
        query: textQuery ? String(textQuery) : undefined,
        maxResults,
        anywhere,
        provider: provider ? String(provider) : undefined,
        force: Boolean(force),
        includePhotos: Boolean(include_photos),
      });

      if (discoveryJobId) {
        res.status(202).json({
          status: 'accepted',
          mode: 'queued',
          job_id: discoveryJobId,
          provider: provider || 'default chain',
          message:
            'Discovery queued. The worker scrapes the provider chain, then enriches each venue. ' +
            'Poll /api/v1/venues/jobs/:jobId or GET /api/v1/venues.',
        });
        return;
      }
    }

    // Redis unavailable (or async disabled): run the whole pipeline inline.
    const result = await searchPlaces({
      lat: latitude,
      lng: longitude,
      radius: rad,
      keyword,
      query: textQuery ? String(textQuery) : undefined,
      maxResults,
      anywhere,
      provider: provider ? String(provider) : undefined,
    });

    const warnings: string[] = result.warning ? [result.warning] : [];
    if (useQueue) warnings.push('Redis queue unavailable - the scan ran synchronously.');
    for (const attempt of result.attempted || []) {
      warnings.push(`${attempt.provider}: ${attempt.reason}`);
    }

    if (result.blocked) {
      res.status(503).json({
        status: 'error',
        provider: result.provider,
        blocked: true,
        warnings,
        message: result.warning || 'No place provider could serve this request.',
      });
      return;
    }

    const reports = [];
    for (const place of result.places) {
      reports.push(
        await EnrichmentService.enrichPlace(place, result.source, {
          provider: result.provider,
          force: Boolean(force),
          includePhotos: Boolean(include_photos),
        })
      );
    }

    const venues = await Venue.find({
      google_place_id: { $in: result.places.map((p) => p.place_id) },
    }).lean();

    res.json({
      status: 'success',
      mode: 'sync',
      count: venues.length,
      data_source: result.source,
      provider: result.provider,
      warnings,
      reports,
      data: venues,
    });
  });

  /**
   * POST /api/v1/venues/ingest
   * Ingests venues the operator already knows the address of: `{ url }` or
   * `{ urls: [...] }`.
   *
   * The full enrichment pipeline runs unchanged - website audit, menu crawl,
   * WebP conversion - so a URL-sourced venue is queryable and exportable
   * exactly like a Maps-discovered one. What differs is provenance: these rows
   * carry `data_source: "web_menu"` and no Google place id.
   */
  public static ingestUrls = asyncHandler(async (req: Request, res: Response) => {
    const body = req.body || {};
    const rawUrls: unknown[] = Array.isArray(body.urls)
      ? body.urls
      : body.url !== undefined
        ? [body.url]
        : [];

    if (!rawUrls.length) throw new ApiError(400, 'Provide "url" or a non-empty "urls" array');
    if (rawUrls.length > MAX_INGEST_URLS) {
      throw new ApiError(400, `At most ${MAX_INGEST_URLS} URLs per request, got ${rawUrls.length}`);
    }

    const lat = body.lat !== undefined ? num(body.lat, NaN) : undefined;
    const lng = body.lng !== undefined ? num(body.lng, NaN) : undefined;
    const hasPoint = Number.isFinite(lat) && Number.isFinite(lng);
    if ((lat !== undefined || lng !== undefined) && !hasPoint) {
      throw new ApiError(400, 'lat and lng must be supplied together as numbers');
    }
    if (hasPoint && (lat! < -90 || lat! > 90 || lng! < -180 || lng! > 180)) {
      throw new ApiError(400, 'lat/lng out of range');
    }

    // Only meaningful for a single URL: one coordinate pair cannot describe
    // several different venues.
    if (hasPoint && rawUrls.length > 1) {
      throw new ApiError(400, 'lat/lng may only be given when ingesting a single URL');
    }

    const name = body.name ? String(body.name).trim() : undefined;
    if (name && rawUrls.length > 1) {
      throw new ApiError(400, 'name may only be given when ingesting a single URL');
    }

    const force = Boolean(body.force);
    const includePhotos = Boolean(body.include_photos);
    const maxMenuPages = body.max_pages !== undefined
      ? Math.min(60, Math.max(1, Math.trunc(num(body.max_pages, 20))))
      : undefined;
    const useQueue = body.async !== false;

    const places: IGooglePlaceRaw[] = rawUrls.map((raw) => {
      const url = parseIngestUrl(raw);
      return {
        place_id: urlPlaceId(url),
        name: name || hostLabel(url),
        website: url.toString(),
        types: ['restaurant'],
        ...(hasPoint ? { geometry: { location: { lat: lat!, lng: lng! } } } : {}),
      };
    });

    const jobOptions = {
      provider: 'web_menu',
      force,
      includePhotos,
      preferScannedName: !name,
      maxMenuPages,
    };

    // Queued by default: a crawl walks every section page of the menu, which
    // takes far longer than an HTTP request should.
    if (useQueue) {
      const queued: Array<{ url: string; place_id: string; job_id: string }> = [];
      for (const place of places) {
        const jobId = await enqueueScrape({ place, source: 'web_menu', ...jobOptions });
        if (!jobId) break;
        queued.push({ url: place.website!, place_id: place.place_id, job_id: jobId });
      }

      if (queued.length === places.length) {
        res.status(202).json({
          status: 'accepted',
          mode: 'queued',
          count: queued.length,
          jobs: queued,
          message:
            'Ingestion queued. The worker audits each site, crawls its menu sections and ' +
            'converts images. Poll /api/v1/venues/jobs/:jobId or GET /api/v1/venues?source=web_menu.',
        });
        return;
      }
    }

    // Redis unavailable (or async disabled): run the pipeline inline.
    const reports = [];
    for (const place of places) {
      reports.push(await EnrichmentService.enrichPlace(place, 'web_menu', jobOptions));
    }

    const venues = await Venue.find({
      google_place_id: { $in: places.map((place) => place.place_id) },
    }).lean();

    res.json({
      status: 'success',
      mode: 'sync',
      count: venues.length,
      warnings: useQueue ? ['Redis queue unavailable - ingestion ran synchronously.'] : [],
      reports,
      data: venues,
    });
  });

  /** GET /api/v1/venues - filtered, paginated listing. */
  public static listVenues = asyncHandler(async (req: Request, res: Response) => {
    const page = Math.max(1, Math.trunc(num(req.query.page, 1)));
    const limit = Math.min(200, Math.max(1, Math.trunc(num(req.query.limit, 20))));
    const filter = buildFilter(req.query as Record<string, any>);

    const requestedSort = String(req.query.sort || 'updated_at');
    const allowedSort = ['updated_at', 'created_at', 'rating', 'name', 'user_ratings_total', 'lead.score'];
    const sortField = allowedSort.includes(requestedSort) ? requestedSort : 'updated_at';
    // Names read A-Z unless asked otherwise; everything else is largest first.
    const ascending = req.query.order ? req.query.order === 'asc' : sortField === 'name';
    // _id breaks ties, otherwise equal rows can repeat or vanish between pages.
    const sort: Record<string, 1 | -1> = { [sortField]: ascending ? 1 : -1, _id: -1 };

    const [venues, total] = await Promise.all([
      Venue.find(filter)
        .sort(sort)
        .collation({ locale: 'tr' })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      Venue.countDocuments(filter),
    ]);

    res.json({
      status: 'success',
      count: venues.length,
      pagination: { page, limit, total, pages: Math.ceil(total / limit) || 0 },
      data: req.query.view === 'summary' ? venues.map(toSummary) : venues,
    });
  });

  /**
   * GET /api/v1/venues/nearby?lat=&lng=&radius=
   * 2dsphere `$near` query (spec §2.1).
   */
  public static findNearby = asyncHandler(async (req: Request, res: Response) => {
    const lat = num(req.query.lat, NaN);
    const lng = num(req.query.lng, NaN);

    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      throw new ApiError(400, 'lat and lng query parameters are required');
    }
    if (lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      throw new ApiError(400, 'lat/lng out of range');
    }

    const radius = Math.min(Math.max(num(req.query.radius, 2000), 1), 100000);
    const limit = Math.min(200, Math.max(1, Math.trunc(num(req.query.limit, 50))));

    const filter: FilterQuery<IVenueDocument> = {
      ...buildFilter(req.query as Record<string, any>),
      location: {
        $near: {
          $geometry: { type: 'Point', coordinates: [lng, lat] },
          $maxDistance: radius,
        },
      },
    };

    const venues = await Venue.find(filter).limit(limit).lean();

    // $near returns nearest-first; surface the actual distance for the UI.
    const withDistance = venues.map((venue: any) => ({
      ...venue,
      distance_meters: Math.round(
        haversine(lat, lng, venue.location.coordinates[1], venue.location.coordinates[0])
      ),
    }));

    res.json({
      status: 'success',
      query: { lat, lng, radius_meters: radius },
      count: withDistance.length,
      data: req.query.view === 'summary' ? withDistance.map(toSummary) : withDistance,
    });
  });

  /**
   * POST /api/v1/venues/within
   * 2dsphere `$geoWithin` over a bounding box or a GeoJSON polygon (spec §2.1).
   */
  public static findWithin = asyncHandler(async (req: Request, res: Response) => {
    const { bbox, polygon } = req.body || {};
    let geoWithin: Record<string, any>;

    if (Array.isArray(bbox) && bbox.length === 4) {
      // [minLng, minLat, maxLng, maxLat]
      const [minLng, minLat, maxLng, maxLat] = bbox.map(Number);
      if ([minLng, minLat, maxLng, maxLat].some((v) => !Number.isFinite(v))) {
        throw new ApiError(400, 'bbox must contain four numbers: [minLng, minLat, maxLng, maxLat]');
      }
      geoWithin = { $box: [[minLng, minLat], [maxLng, maxLat]] };
    } else if (Array.isArray(polygon) && polygon.length >= 3) {
      const ring = polygon.map((point: number[]) => [Number(point[0]), Number(point[1])]);
      // GeoJSON requires an explicitly closed ring.
      const first = ring[0];
      const last = ring[ring.length - 1];
      if (first[0] !== last[0] || first[1] !== last[1]) ring.push([first[0], first[1]]);
      geoWithin = { $geometry: { type: 'Polygon', coordinates: [ring] } };
    } else {
      throw new ApiError(400, 'Provide either bbox: [minLng, minLat, maxLng, maxLat] or polygon: [[lng, lat], ...]');
    }

    const limit = Math.min(500, Math.max(1, Math.trunc(num(req.body.limit, 100))));
    const filter: FilterQuery<IVenueDocument> = {
      ...buildFilter(req.body || {}),
      location: { $geoWithin: geoWithin },
    };

    const venues = await Venue.find(filter).limit(limit).lean();
    res.json({ status: 'success', count: venues.length, data: venues });
  });

  /** GET /api/v1/venues/stats - market intelligence aggregates. */
  public static getStats = asyncHandler(async (_req: Request, res: Response) => {
    const [totals] = await Venue.aggregate([
      {
        $group: {
          _id: null,
          total_venues: { $sum: 1 },
          with_website: { $sum: { $cond: ['$digital_presence.has_website', 1, 0] } },
          with_qr_menu: { $sum: { $cond: ['$digital_presence.has_qr_menu', 1, 0] } },
          with_online_ordering: { $sum: { $cond: ['$digital_presence.supports_online_ordering', 1, 0] } },
          with_email: { $sum: { $cond: [{ $gt: [{ $size: { $ifNull: ['$contacts.emails', []] } }, 0] }, 1, 0] } },
          avg_rating: { $avg: '$rating' },
          hot_leads: { $sum: { $cond: [{ $gte: ['$lead.score', 70] }, 1, 0] } },
          menu_items: {
            $sum: {
              $reduce: {
                input: { $ifNull: ['$menu.categories', []] },
                initialValue: 0,
                in: { $add: ['$$value', { $size: { $ifNull: ['$$this.items', []] } }] },
              },
            },
          },
        },
      },
    ]);

    const [byProvider, byCity, bySource, byCrm] = await Promise.all([
      Venue.aggregate([
        { $match: { 'digital_presence.qr_menu_provider': { $nin: [null, ''] } } },
        { $group: { _id: '$digital_presence.qr_menu_provider', count: { $sum: 1 } } },
        { $sort: { count: -1 } },
        { $limit: 15 },
      ]),
      Venue.aggregate([
        { $match: { 'address.city': { $nin: [null, ''] } } },
        { $group: { _id: '$address.city', count: { $sum: 1 } } },
        { $sort: { count: -1 } },
        { $limit: 15 },
      ]),
      Venue.aggregate([{ $group: { _id: '$data_source', count: { $sum: 1 } } }]),
      Venue.aggregate([{ $group: { _id: { $ifNull: ['$crm.status', 'new'] }, count: { $sum: 1 } } }]),
    ]);

    const summary = totals || {
      total_venues: 0,
      with_website: 0,
      with_qr_menu: 0,
      with_online_ordering: 0,
      with_email: 0,
      avg_rating: null,
      hot_leads: 0,
      menu_items: 0,
    };
    delete (summary as any)._id;

    res.json({
      status: 'success',
      summary: {
        ...summary,
        avg_rating: summary.avg_rating ? Math.round(summary.avg_rating * 100) / 100 : null,
        qr_menu_penetration_percent: summary.total_venues
          ? Math.round((summary.with_qr_menu / summary.total_venues) * 1000) / 10
          : 0,
      },
      by_qr_provider: byProvider.map((r) => ({ provider: r._id, count: r.count })),
      by_city: byCity.map((r) => ({ city: r._id, count: r.count })),
      by_data_source: bySource.map((r) => ({ source: r._id, count: r.count })),
      by_crm_status: byCrm.map((r) => ({ status: r._id, count: r.count })),
      retention: await retentionStats(),
      image_pipeline: ImageService.storageStats(),
      queue: await getQueueStats(),
      providers: providerStatus(),
    });
  });

  /** GET /api/v1/venues/export?format=json|xml|csv - bulk export with filters. */
  public static exportAll = asyncHandler(async (req: Request, res: Response) => {
    const format = parseFormat(req.query.format);

    const limit = Math.min(MAX_EXPORT, Math.max(1, Math.trunc(num(req.query.limit, 1000))));
    const venues = (await Venue.find(buildFilter(req.query as Record<string, any>))
      .sort({ updated_at: -1 })
      .limit(limit)) as IVenueDocument[];

    sendExport(res, venues, format, `placefind_export_${new Date().toISOString().slice(0, 10)}`);
  });

  /** GET /api/v1/venues/jobs/:jobId - enrichment job status. */
  public static getJobStatus = asyncHandler(async (req: Request, res: Response) => {
    const stats = await getQueueStats();
    if (!stats.available) throw new ApiError(503, 'Redis queue is not available');

    const job = await findJob(String(req.params.jobId));
    if (!job) throw new ApiError(404, 'Job not found');

    res.json({
      status: 'success',
      data: {
        id: job.id,
        name: job.name,
        state: await job.getState(),
        attempts_made: job.attemptsMade,
        progress: job.progress,
        kind: isDiscoverJob(job.data) ? 'discovery' : 'enrichment',
        place: isDiscoverJob(job.data) ? undefined : job.data.place?.name,
        result: job.returnvalue,
        failed_reason: job.failedReason,
        processed_on: job.processedOn,
        finished_on: job.finishedOn,
      },
    });
  });

  /** GET /api/v1/venues/:id */
  public static getVenueById = asyncHandler(async (req: Request, res: Response) => {
    if (!mongoose.isValidObjectId(req.params.id)) throw new ApiError(400, 'Invalid venue id');

    const venue = await Venue.findById(req.params.id).lean();
    if (!venue) throw new ApiError(404, 'Venue not found');

    res.json({ status: 'success', data: { ...venue, retention_until: retentionUntil(venue) } });
  });

  /** GET /api/v1/venues/:id/export?format=json|xml|csv */
  public static exportVenue = asyncHandler(async (req: Request, res: Response) => {
    if (!mongoose.isValidObjectId(req.params.id)) throw new ApiError(400, 'Invalid venue id');

    const format = parseFormat(req.query.format);

    const venue = (await Venue.findById(req.params.id)) as IVenueDocument | null;
    if (!venue) throw new ApiError(404, 'Venue not found');

    sendExport(res, [venue], format, `venue_${venue._id}`);
  });

  /** POST /api/v1/venues/:id/refresh - re-run the pipeline for one venue. */
  public static refreshVenue = asyncHandler(async (req: Request, res: Response) => {
    if (!mongoose.isValidObjectId(req.params.id)) throw new ApiError(400, 'Invalid venue id');

    const venue = await Venue.findById(req.params.id);
    if (!venue) throw new ApiError(404, 'Venue not found');

    const includePhotos = Boolean(req.body?.include_photos);
    const jobId = await queueRefresh(venue, includePhotos);
    if (jobId) {
      res.status(202).json({ status: 'accepted', mode: 'queued', job_id: jobId });
      return;
    }

    const { place, preferScannedName } = refreshInput(venue);
    const report = await EnrichmentService.enrichPlace(place, venue.data_source, {
      provider: venue.provider,
      force: true,
      includePhotos,
      preferScannedName,
    });
    res.json({ status: 'success', mode: 'sync', report });
  });

  /** PATCH /api/v1/venues/:id - correct contact data and drive the sales pipeline. */
  public static updateVenue = asyncHandler(async (req: Request, res: Response) => {
    if (!mongoose.isValidObjectId(req.params.id)) throw new ApiError(400, 'Invalid venue id');
    const venue = await Venue.findById(req.params.id);
    if (!venue) throw new ApiError(404, 'Venue not found');

    const body = req.body || {};
    const manual = new Set(venue.manual_fields || []);
    const correct = (path: string, value: unknown): void => {
      if (JSON.stringify(venue.get(path)) === JSON.stringify(value)) return;
      venue.set(path, value);
      manual.add(path);
    };

    const before = {
      phones: Array.from(venue.contacts?.phone_numbers || []),
      emails: Array.from(venue.contacts?.emails || []),
    };

    if (body.name !== undefined) {
      const name = String(body.name).trim().slice(0, 200);
      if (!name) throw new ApiError(400, 'name cannot be empty');
      correct('name', name);
    }
    if (body.phone_numbers !== undefined) {
      const phones = textList(body.phone_numbers, 'phone_numbers').map((p) => ScannerService.normalizePhone(p) || p);
      correct('contacts.phone_numbers', Array.from(new Set(phones)));
    }
    if (body.emails !== undefined) {
      const emails = textList(body.emails, 'emails');
      const invalid = emails.find((email) => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email));
      if (invalid) throw new ApiError(400, `"${invalid}" is not a valid email address`);
      correct('contacts.emails', emails);
    }
    if (body.phone_numbers !== undefined || body.emails !== undefined) {
      const { phone_numbers = [], emails = [], sources } = venue.contacts;
      const typed = (kind: 'phone' | 'email', values: string[], before: string[]) =>
        values.filter((value) => !before.includes(value)).map((value) => ({ kind, value, origin: 'manual' as const }));
      venue.set('contacts.sources', mergeContactSources(
        sources,
        [...typed('phone', phone_numbers, before.phones), ...typed('email', emails, before.emails)],
        { phone_numbers, emails }
      ));
    }

    if (body.crm !== undefined) {
      const { status, notes, tags } = body.crm || {};
      if (status !== undefined) {
        if (!CRM_STATUSES.includes(status)) {
          throw new ApiError(400, `crm.status must be one of ${CRM_STATUSES.join(', ')}`);
        }
        if (status !== 'do_not_contact') venue.set('crm.opted_out_at', undefined);
        else if (!isOptedOut(venue)) venue.set('crm.opted_out_at', new Date());
        venue.set('crm.status', status);
      }
      if (notes !== undefined) venue.set('crm.notes', String(notes).slice(0, 5000));
      if (tags !== undefined) venue.set('crm.tags', textList(tags, 'crm.tags'));
      venue.set('crm.updated_at', new Date());
    }

    if (manual.size) venue.set('manual_fields', Array.from(manual));
    venue.set('lead', scoreLead(venue, Boolean(venue.lead?.reasons?.includes('website_down'))));
    await venue.save();
    res.json({ status: 'success', data: venue });
  });

  /** POST /api/v1/venues/bulk - { ids, action: refresh | delete | crm_status, value? } */
  public static bulkAction = asyncHandler(async (req: Request, res: Response) => {
    const { action, value } = req.body || {};
    const ids = objectIds(req.body?.ids ?? []);
    if (!ids.length) throw new ApiError(400, 'ids must not be empty');
    const selection = { _id: { $in: ids } };

    if (action === 'delete') {
      const { deletedCount } = await Venue.deleteMany({ ...selection, ...NOT_OPTED_OUT });
      res.json({ status: 'success', affected: deletedCount, skipped: await Venue.countDocuments(selection) });
      return;
    }

    if (action === 'crm_status') {
      if (!CRM_STATUSES.includes(value)) {
        throw new ApiError(400, `value must be one of ${CRM_STATUSES.join(', ')}`);
      }
      const now = new Date();
      const total = await Venue.countDocuments(selection);
      // A refusal is lifted one venue at a time, never swept away by a bulk edit.
      const { matchedCount } = await Venue.updateMany({ ...selection, ...NOT_OPTED_OUT }, {
        $set: {
          'crm.status': value,
          'crm.updated_at': now,
          ...(value === 'do_not_contact' ? { 'crm.opted_out_at': now } : {}),
        },
      });
      res.json({ status: 'success', affected: matchedCount, skipped: total - matchedCount });
      return;
    }

    if (action === 'refresh') {
      const jobIds: string[] = [];
      for (const venue of await Venue.find(selection)) {
        const jobId = await queueRefresh(venue, false);
        if (!jobId) throw new ApiError(503, 'Redis queue is not available for bulk refresh');
        jobIds.push(jobId);
      }
      res.status(202).json({ status: 'accepted', affected: jobIds.length, job_ids: jobIds });
      return;
    }

    throw new ApiError(400, 'action must be refresh, delete or crm_status');
  });

  /**
   * GET /api/v1/venues/menu-items?q=latte&city=&district=
   * What a product costs across the collected menus.
   */
  public static searchMenuItems = asyncHandler(async (req: Request, res: Response) => {
    const q = String(req.query.q || '').trim();
    if (q.length < 2) throw new ApiError(400, 'q must be at least 2 characters');
    const name = { $regex: turkishPattern(q), $options: 'i' };
    const { city, district } = req.query;

    const rows: any[] = await Venue.aggregate([
      {
        $match: {
          ...buildFilter({ city, district }),
          // Sample menus are invented and would poison a price comparison.
          data_source: { $ne: 'mock' },
          'menu.categories.items.name': name,
        },
      },
      { $unwind: '$menu.categories' },
      { $unwind: '$menu.categories.items' },
      // Price 0 means the source printed none.
      { $match: { 'menu.categories.items.name': name, 'menu.categories.items.price': { $gt: 0 } } },
      {
        $project: {
          _id: 0,
          venue_id: '$_id',
          venue: '$name',
          city: '$address.city',
          district: '$address.district',
          category: '$menu.categories.name',
          item: '$menu.categories.items.name',
          price: '$menu.categories.items.price',
          currency: { $ifNull: ['$menu.categories.items.currency', '$menu.currency'] },
          image: '$menu.categories.items.webp_image_url',
          menu_updated_at: '$menu.updated_at',
        },
      },
      { $sort: { price: 1 } },
      { $limit: 5000 },
    ]);

    // Averaging lira with euro is meaningless: report the most common currency
    // and say how many rows were left out.
    const counts = new Map<string, number>();
    for (const row of rows) {
      row.currency = ScraperService.normalizeCurrency(row.currency || 'TRY');
      counts.set(row.currency, (counts.get(row.currency) || 0) + 1);
    }
    const currency = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] || 'TRY';
    const matched = rows.filter((row) => row.currency === currency);
    const prices = matched.map((row) => row.price);
    const middle = Math.floor(prices.length / 2);
    const round = (n: number): number => Math.round(n * 100) / 100;

    res.json({
      status: 'success',
      query: q,
      summary: prices.length
        ? {
            currency,
            count: prices.length,
            venue_count: new Set(matched.map((row) => String(row.venue_id))).size,
            min: prices[0],
            max: prices[prices.length - 1],
            median: round(prices.length % 2 ? prices[middle] : (prices[middle - 1] + prices[middle]) / 2),
            average: round(prices.reduce((sum, price) => sum + price, 0) / prices.length),
            excluded_other_currency: rows.length - matched.length,
          }
        : null,
      data: matched.slice(0, 300),
    });
  });

  /**
   * GET /api/v1/venues/jobs[?ids=a,b] - the given jobs, or the most recent ones.
   */
  public static listJobs = asyncHandler(async (req: Request, res: Response) => {
    const stats = await getQueueStats();
    if (!stats.available) throw new ApiError(503, 'Redis queue is not available');

    const ids = String(req.query.ids || '').split(',').filter(Boolean).slice(0, 200);
    const jobs = ids.length
      ? await Promise.all(ids.map((id) => findJob(id)))
      : (
          await Promise.all(
            [getDiscoverQueue(), getScrapeQueue()].map((queue) =>
              // Finished and running work; a scan's waiting searches would fill the page.
              queue.getJobs(['active', 'failed', 'completed'], 0, 20)
            )
          )
        ).flat();

    const data = await Promise.all(jobs.filter((job): job is Job => Boolean(job)).map(describeJob));
    data.sort((a, b) => b.created_on - a.created_on);
    res.json({ status: 'success', queue: stats, data });
  });

  /** DELETE /api/v1/venues/:id */
  public static deleteVenue = asyncHandler(async (req: Request, res: Response) => {
    if (!mongoose.isValidObjectId(req.params.id)) throw new ApiError(400, 'Invalid venue id');

    const venue = await Venue.findOneAndDelete({ _id: req.params.id, ...NOT_OPTED_OUT });
    if (!venue) {
      if (!(await Venue.exists({ _id: req.params.id }))) throw new ApiError(404, 'Venue not found');
      throw new ApiError(409, 'Bu mekan "İletişime geçme" işaretli. Silinirse sonraki tarama onu işaretsiz olarak geri getirir. Bilgilerini kaldırmak için telefon ve e-posta alanlarını boşaltın.');
    }

    res.json({ status: 'success', message: `Venue "${venue.name}" deleted` });
  });
}

/** Great-circle distance in meters. */
function haversine(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371000;
  const toRad = (deg: number): number => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}
