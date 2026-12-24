import { Queue, QueueEvents, JobsOptions } from 'bullmq';
import { getRedisConnection, isRedisAvailable } from './connection';
import { IGooglePlaceRaw } from '../services/googlePlaces.service';
import { DataSource } from '../models/Venue';

// BullMQ v6 rejects ':' in queue names; the namespace goes in `prefix`.
export const SCRAPE_QUEUE_NAME = 'scrape';
/** Maps searches run one at a time: each needs most of the worker's memory. */
export const DISCOVER_QUEUE_NAME = 'discover';
export const QUEUE_PREFIX = 'placefind';

export const JOB_ENRICH = 'enrich-venue';
export const JOB_DISCOVER = 'discover-venues';

export interface IEnrichJobData {
  place: IGooglePlaceRaw;
  source: DataSource;
  /** Provider that produced the row; drives details/photo handling downstream. */
  provider?: string;
  force?: boolean;
  includePhotos?: boolean;
  maxPhotos?: number;
  /** URL ingestion: let the scanned page name the venue. */
  preferScannedName?: boolean;
  /** Page budget for the menu crawler. */
  maxMenuPages?: number;
  /** Area scan this venue was found by. */
  scanId?: string;
}

/**
 * Discovery runs in the worker rather than the API: only the worker image ships
 * Chromium, and a 30s Maps scrape must never block an HTTP request.
 */
export interface IDiscoverJobData {
  lat: number;
  lng: number;
  radius: number;
  keyword?: string;
  query?: string;
  maxResults?: number;
  anywhere?: boolean;
  provider?: string;
  force?: boolean;
  includePhotos?: boolean;
  scanId?: string;
  /** Index into the scan's cells. */
  cell?: number;
}

export type IScrapeJobData = IEnrichJobData | IDiscoverJobData;

export function isDiscoverJob(data: IScrapeJobData): data is IDiscoverJobData {
  return !('place' in data);
}

let queue: Queue<IScrapeJobData> | null = null;
let discoverQueue: Queue<IScrapeJobData> | null = null;
let queueEvents: QueueEvents | null = null;

export function getScrapeQueue(): Queue<IScrapeJobData> {
  if (!queue) {
    queue = new Queue<IScrapeJobData>(SCRAPE_QUEUE_NAME, {
      connection: getRedisConnection(),
      prefix: QUEUE_PREFIX,
      defaultJobOptions: {
        attempts: 3,
        backoff: { type: 'exponential', delay: 3000 },
        removeOnComplete: { age: 3600, count: 500 },
        removeOnFail: { age: 86400, count: 500 },
      },
    });
  }
  return queue;
}

export function getDiscoverQueue(): Queue<IScrapeJobData> {
  if (!discoverQueue) {
    discoverQueue = new Queue<IScrapeJobData>(DISCOVER_QUEUE_NAME, {
      connection: getRedisConnection(),
      prefix: QUEUE_PREFIX,
      defaultJobOptions: {
        removeOnComplete: { age: 3600, count: 500 },
        removeOnFail: { age: 86400, count: 500 },
      },
    });
  }
  return discoverQueue;
}

/** Finds a job of either kind by id. */
export function findJob(id: string) {
  return (id.startsWith('discover-') ? getDiscoverQueue() : getScrapeQueue()).getJob(id);
}

export function getScrapeQueueEvents(): QueueEvents {
  if (!queueEvents) {
    queueEvents = new QueueEvents(SCRAPE_QUEUE_NAME, {
      connection: getRedisConnection(),
      prefix: QUEUE_PREFIX,
    });
  }
  return queueEvents;
}

/** Enqueues one venue enrichment job, de-duplicated by place_id. */
export async function enqueueScrape(
  data: IEnrichJobData,
  options: JobsOptions = {}
): Promise<string | null> {
  if (!(await isRedisAvailable())) return null;

  // BullMQ forbids ':' in custom job ids, so sanitise the place id.
  const safeId = data.place.place_id.replace(/[^A-Za-z0-9_-]/g, '_');

  // De-duplication should only cover work still in flight. BullMQ also ignores
  // an id whose finished job is retained (1h completed, 24h failed), which
  // would report "queued" for a retry that never runs.
  if (!data.force) {
    const previous = await getScrapeQueue().getJob(safeId);
    if (previous && ((await previous.isCompleted()) || (await previous.isFailed()))) {
      await previous.remove().catch(() => undefined);
    }
  }

  const job = await getScrapeQueue().add(JOB_ENRICH, data, {
    jobId: data.force ? `${safeId}-${Date.now()}` : safeId,
    ...options,
  });
  return job.id ?? null;
}

/** Enqueues a Maps discovery scan; the worker fans out enrichment jobs itself. */
export async function enqueueDiscovery(
  data: IDiscoverJobData,
  options: JobsOptions = {}
): Promise<string | null> {
  if (!(await isRedisAvailable())) return null;

  const job = await getDiscoverQueue().add(JOB_DISCOVER, data, {
    jobId: `discover-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    // Discovery is a browser session, not a retryable HTTP call.
    attempts: 1,
    ...options,
  });
  return job.id ?? null;
}

/** Drops a stopped scan's remaining searches; its found venues stay queued. */
export async function removeScanSearches(scanId: string): Promise<void> {
  const jobs = await getDiscoverQueue().getJobs(['waiting', 'delayed'], 0, -1);
  await Promise.all(
    jobs
      .filter((job) => job && isDiscoverJob(job.data) && job.data.scanId === scanId)
      .map((job) => job.remove().catch(() => undefined))
  );
}

export async function getQueueStats(): Promise<{
  available: boolean;
  waiting?: number;
  active?: number;
  completed?: number;
  failed?: number;
  delayed?: number;
}> {
  if (!(await isRedisAvailable())) return { available: false };

  const states = ['waiting', 'active', 'completed', 'failed', 'delayed'] as const;
  const [scrape, discover] = await Promise.all([
    getScrapeQueue().getJobCounts(...states),
    getDiscoverQueue().getJobCounts(...states),
  ]);
  const total = Object.fromEntries(states.map((key) => [key, (scrape[key] || 0) + (discover[key] || 0)]));
  return { available: true, ...total };
}

export async function closeQueue(): Promise<void> {
  await queueEvents?.close().catch(() => undefined);
  await queue?.close().catch(() => undefined);
  await discoverQueue?.close().catch(() => undefined);
  discoverQueue = null;
  queue = null;
  queueEvents = null;
}
