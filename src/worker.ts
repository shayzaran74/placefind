import mongoose from 'mongoose';
import { Worker, Job } from 'bullmq';
import { config } from './config';
import { getRedisConnection } from './queue/connection';
import {
  SCRAPE_QUEUE_NAME,
  DISCOVER_QUEUE_NAME,
  QUEUE_PREFIX,
  IScrapeJobData,
  IEnrichJobData,
  IDiscoverJobData,
  isDiscoverJob,
  enqueueScrape,
  removeScanSearches,
} from './queue/scrape.queue';
import { searchPlaces } from './providers';
import { EnrichmentService } from './services/enrichment.service';
import { RenderService } from './services/render.service';
import { ProviderBlockedError } from './providers/types';
import { UnrecoverableError } from 'bullmq';
import { Venue } from './models/Venue';
import { Scan } from './models/Scan';
import { insideArea } from './services/scanPlan';
import { distanceMeters } from './services/mapsParser';
import { IGooglePlaceRaw } from './services/googlePlaces.service';

/** A venue waiting this long for its audit was lost with its queue. */
const QUEUE_STALE_MS = 6 * 3600_000;

/** Rows whose Maps page never opened hold a name and a point, nothing else. */
const DETAILED = [{ 'categories.0': { $exists: true } }, { 'address.city': { $type: 'string' as const } }];

/**
 * Scraper worker process (spec §2 - "Scraper Workers / Playwright").
 * Runs as its own container so scraping never blocks the API event loop.
 */
async function bootstrap(): Promise<void> {
  await mongoose.connect(config.mongoUri, { serverSelectionTimeoutMS: 10000 });
  console.log(`[Worker] MongoDB connected`);

  /** Books one finished search on its scan and closes the scan after the last. */
  async function closeSearch(data: IDiscoverJobData, inc: Record<string, number>, hits = 0): Promise<void> {
    if (!data.scanId) return;
    const cell = `cells.${data.cell ?? 0}`;
    const scan = await Scan.findOneAndUpdate(
      { _id: data.scanId },
      { $inc: { done: 1, [`${cell}.done`]: 1, [`${cell}.hits`]: hits, ...inc } },
      { new: true }
    );
    if (scan && scan.done >= scan.total && scan.status === 'running') {
      await Scan.updateOne({ _id: scan._id }, { $set: { status: 'completed', finished_at: new Date() } });
    }
  }

  /**
   * Discovery: scrape the provider chain for places, then fan out one
   * enrichment job per venue. Runs here because only this image ships Chromium.
   */
  async function runDiscovery(job: Job, data: IDiscoverJobData): Promise<unknown> {
    console.log(
      `[Worker] Job ${job.id}: discovering places near ${data.lat},${data.lng} (r=${data.radius}m)`
    );

    const scan = data.scanId ? await Scan.findById(data.scanId).lean() : null;
    const cell = scan?.cells[data.cell ?? 0];
    if (data.scanId && scan?.status !== 'running') return { discovered: 0, job_ids: [], skipped: true };
    // Two topics found nothing here: it is countryside, not worth twenty more.
    if (scan && cell && cell.done >= 2 && !cell.hits) {
      await closeSearch(data, {});
      return { discovered: 0, job_ids: [], skipped: true };
    }

    const jobIds: string[] = [];
    let hits = 0;
    // The outline already proved the place lies in this district, which some
    // Maps addresses leave out or garble ("Mithatpaşa Cd. No:62, 06420 Ankara").
    const [district, city] = scan?.area ? scan.label.split(/[,/]/).map((part) => part.trim()) : [];
    // A neighbourhood has an outline too; only a name Maps itself uses as a
    // district may be filled in as one.
    const isDistrict =
      Boolean(district && city) &&
      Boolean(await Venue.exists({ data_source: 'maps_scraper', 'address.district': district, 'address.city': city }));
    const store = async (place: IGooglePlaceRaw, provider: string, source: any): Promise<void> => {
      if (isDistrict && place.formatted_address) {
        place.address_parts = { ...place.address_parts, district, city };
      }
      const bare = place.formatted_address
        ? await Venue.exists({ google_place_id: place.place_id, $nor: DETAILED })
        : null;
      await EnrichmentService.storeDiscovered(place, source, provider);
      const id = await enqueueScrape({
        place,
        source,
        provider,
        // Complete the bare row instead of skipping it as already audited.
        force: data.force || Boolean(bare),
        includePhotos: data.includePhotos,
        scanId: data.scanId,
      });
      if (id) jobIds.push(id);
      if (scan) await Scan.updateOne({ _id: scan._id }, { $inc: { found: 1 } });
    };
    const streamed = new Set<string>();

    const result = await searchPlaces({
      accepts: scan
        ? (point) => {
            const { lat, lng, radius } = scan.centre;
            const ok =
              distanceMeters(lat, lng, point.lat, point.lng) <= radius * 1.1 &&
              (!scan.area || insideArea(scan.area, point));
            if (ok && cell && distanceMeters(cell.lat, cell.lng, point.lat, point.lng) <= cell.radius * 1.3) hits++;
            return ok;
          }
        : undefined,
      isKnown: data.force
        ? undefined
        : async (placeId) =>
            Boolean(
              await Venue.exists({
                google_place_id: placeId,
                $and: [
                  { $or: DETAILED },
                  {
                    $or: [
                      { 'enrichment.last_run_at': { $exists: true } },
                      {
                        'enrichment.status': { $in: ['queued', 'processing'] },
                        updated_at: { $gt: new Date(Date.now() - QUEUE_STALE_MS) },
                      },
                    ],
                  },
                ],
              })
            ),
      onPlace: async (place) => {
        streamed.add(place.place_id);
        await store(place, 'maps_scraper', 'maps_scraper');
      },
      shouldStop: scan
        ? async () => !(await Scan.exists({ _id: scan._id, status: 'running' }))
        : undefined,
      lat: data.lat,
      lng: data.lng,
      radius: data.radius,
      keyword: data.keyword,
      query: data.query,
      maxResults: data.maxResults,
      anywhere: data.anywhere,
      provider: data.provider,
    });

    if (result.blocked) {
      // No provider could serve the scan; surface it instead of retrying blindly.
      const reasons = (result.attempted || [])
        .map((entry) => `${entry.provider}: ${entry.reason.split('\n')[0]}`)
        .join('; ');
      const message = `${result.warning || 'All place providers were unavailable.'}${reasons ? ` (${reasons})` : ''}`;
      // Google said stop. Sending it the scan's remaining searches would only
      // lengthen the ban, so the whole scan ends here.
      if (scan && result.attempted?.some((entry) => entry.reason.startsWith('blocked:'))) {
        await Scan.updateOne(
          { _id: scan._id, status: 'running' },
          { $set: { status: 'blocked', last_error: message, finished_at: new Date() } }
        );
        await removeScanSearches(String(scan._id));
      }
      throw new UnrecoverableError(message);
    }

    // Hosted providers answer in one batch rather than place by place.
    for (const place of result.places) {
      if (!streamed.has(place.place_id)) await store(place, result.provider, result.source);
    }
    if (scan) await closeSearch(data, { known: result.known || 0 }, hits);

    console.log(
      `[Worker] Job ${job.id} discovered ${result.places.length} places via ${result.provider}, ` +
        `queued ${jobIds.length} enrichment jobs.`
    );

    return {
      provider: result.provider,
      source: result.source,
      discovered: result.places.length,
      known: result.known || 0,
      queued: jobIds.length,
      job_ids: jobIds,
      warning: result.warning,
    };
  }

  async function runEnrichment(job: Job, data: IEnrichJobData): Promise<unknown> {
      const { place, source, provider, force, includePhotos, maxPhotos, preferScannedName, maxMenuPages } =
        data;
      console.log(`[Worker] Job ${job.id}: enriching "${place.name}"`);

      await Venue.updateOne(
        // enrichPlace skips an audited venue, which would leave it "processing".
        { google_place_id: place.place_id, ...(force ? {} : { 'enrichment.last_run_at': { $exists: false } }) },
        { $set: { 'enrichment.status': 'processing', 'enrichment.last_job_id': job.id } }
      );

      let report;
      try {
        report = await EnrichmentService.enrichPlace(place, source, {
          provider,
          force,
          includePhotos,
          maxPhotos,
          preferScannedName,
          maxMenuPages,
        });
      } catch (error: any) {
        if (error instanceof ProviderBlockedError) {
          // A bot wall will not clear on retry - record it and stop.
          await Venue.updateOne(
            { google_place_id: place.place_id },
            {
              $set: {
                'enrichment.status': 'captcha_blocked',
                'enrichment.error': error.message,
                'enrichment.last_run_at': new Date(),
              },
            }
          );
          throw new UnrecoverableError(error.message);
        }
        throw error;
      }

      console.log(
        `[Worker] Job ${job.id} done: ${report.name} ` +
          `(${report.extraction_method}, ${report.pages_crawled ?? 1} page(s), ` +
          `${report.images_converted} images, ${(report.bytes_saved / 1024).toFixed(1)} KB saved)`
      );
      if (data.scanId) await Scan.updateOne({ _id: data.scanId }, { $inc: { enriched: 1 } });
      return report;
  }

  const worker = new Worker<IScrapeJobData>(
    SCRAPE_QUEUE_NAME,
    async (job: Job<IScrapeJobData>) =>
      isDiscoverJob(job.data) ? runDiscovery(job, job.data) : runEnrichment(job, job.data),
    {
      connection: getRedisConnection(),
      prefix: QUEUE_PREFIX,
      concurrency: config.scraperConcurrency,
      // Throughput cap keeps scraping paced enough to avoid IP bans.
      limiter: {
        max: config.scraperRateLimitMax,
        duration: config.scraperRateLimitDurationMs,
      },
    }
  );

  const searcher = new Worker<IScrapeJobData>(
    DISCOVER_QUEUE_NAME,
    async (job: Job<IScrapeJobData>) => runDiscovery(job, job.data as IDiscoverJobData),
    {
      connection: getRedisConnection(),
      prefix: QUEUE_PREFIX,
      concurrency: 1,
      // A restart interrupts the running search; known places make its rerun
      // cheap, so a few deploys must not count as a failure.
      maxStalledCount: 10,
    }
  );

  const onFailed = async (job: Job<IScrapeJobData> | undefined, error: Error): Promise<void> => {
    console.error(`[Worker] Job ${job?.id} failed: ${error.message}`);
    if (job?.data.scanId) {
      if (isDiscoverJob(job.data)) {
        await closeSearch(job.data, { failed: 1 }).catch(() => undefined);
        await Scan.updateOne({ _id: job.data.scanId }, { $set: { last_error: error.message.split('\n')[0].slice(0, 300) } })
          .catch(() => undefined);
      } else if (job.attemptsMade >= (job.opts.attempts || 1)) {
        await Scan.updateOne({ _id: job.data.scanId }, { $inc: { enriched: 1 } }).catch(() => undefined);
      }
    }
    if (job?.data && !isDiscoverJob(job.data) && job.data.place?.place_id) {
      await Venue.updateOne(
        // Preserve a captcha_blocked verdict already written by the handler.
        {
          google_place_id: (job.data as IEnrichJobData).place.place_id,
          'enrichment.status': { $ne: 'captcha_blocked' },
        },
        { $set: { 'enrichment.status': 'failed', 'enrichment.error': error.message } }
      ).catch(() => undefined);
    }
  };
  worker.on('failed', onFailed);
  searcher.on('failed', onFailed);

  console.log(
    `[Worker] Listening on "${SCRAPE_QUEUE_NAME}" (concurrency=${config.scraperConcurrency}, ` +
      `provider=${config.placesProvider}, rate=${config.scraperRateLimitMax}/${
        config.scraperRateLimitDurationMs / 1000
      }s, playwright=${config.playwrightEnabled ? 'enabled' : 'disabled'})`
  );

  const shutdown = async (signal: string): Promise<void> => {
    console.log(`[Worker] ${signal} received, draining...`);
    // A search can run for minutes and resumes by itself: do not wait for it.
    await searcher.close(true);
    await worker.close();
    await RenderService.close();
    await mongoose.disconnect();
    process.exit(0);
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

bootstrap().catch((error) => {
  console.error(`[Worker] Bootstrap failed: ${error.message}`);
  process.exit(1);
});
