import { FilterQuery } from 'mongoose';
import { config } from '../config';
import { CrmStatus, IVenueDocument, Venue } from '../models/Venue';

/** Customers are kept for the contract; refusals so that nobody contacts them again. */
const KEPT: CrmStatus[] = ['won', 'do_not_contact'];
const DAY_MS = 24 * 60 * 60 * 1000;

function addMonths(from: Date, months: number): Date {
  const date = new Date(from);
  date.setMonth(date.getMonth() + months);
  return date;
}

/** Venues neither collected nor touched in the sales pipeline since the cutoff. */
function expiredBefore(now: Date): FilterQuery<IVenueDocument> {
  const cutoff = addMonths(now, -config.retentionMonths);
  return {
    'crm.status': { $nin: KEPT },
    created_at: { $lt: cutoff },
    $or: [{ 'crm.updated_at': null }, { 'crm.updated_at': { $lt: cutoff } }],
  };
}

/** When a venue will be deleted; null when it is kept. A re-scan does not extend it. */
export function retentionUntil(venue: Pick<IVenueDocument, 'crm' | 'created_at'>): Date | null {
  if (!config.retentionMonths || !venue.created_at || KEPT.includes(venue.crm?.status || 'new')) return null;
  const last = Math.max(+venue.created_at, +(venue.crm?.updated_at || 0));
  return addMonths(new Date(last), config.retentionMonths);
}

export async function retentionStats(): Promise<{ months: number; due_in_30_days: number }> {
  const months = config.retentionMonths;
  return {
    months,
    due_in_30_days: months ? await Venue.countDocuments(expiredBefore(new Date(Date.now() + 30 * DAY_MS))) : 0,
  };
}

export async function deleteExpiredVenues(now = new Date()): Promise<number> {
  if (!config.retentionMonths) return 0;
  const { deletedCount } = await Venue.deleteMany(expiredBefore(now));
  if (deletedCount) console.log(`[Retention] Deleted ${deletedCount} venues past ${config.retentionMonths} months.`);
  return deletedCount;
}

/** Runs at start and then daily. A failed run is retried by the next one. */
export function scheduleRetention(): void {
  const run = (): void => {
    deleteExpiredVenues().catch((error) => console.error(`[Retention] ${error.message}`));
  };
  run();
  setInterval(run, DAY_MS).unref();
}
