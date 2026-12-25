import type { ContactKind, ContactOrigin, IContactSource, IVenueDocument } from '../models/Venue';

export const PHONE_TYPES = ['mobile', 'landline', 'service'] as const;
export type PhoneType = (typeof PHONE_TYPES)[number];

/** Turkish numbering plan: 5xx mobile, 2xx-4xx geographic, 8xx/9xx service (0850). */
export const PHONE_PATTERNS: Record<PhoneType, RegExp> = {
  mobile: /^\+905\d{9}$/,
  landline: /^\+90[2-4]\d{9}$/,
  service: /^\+90[89]\d{9}$/,
};

/** Undefined for foreign and short (444) numbers, whose type the digits do not tell. */
export const phoneType = (phone: string): PhoneType | undefined =>
  PHONE_TYPES.find((type) => PHONE_PATTERNS[type].test(phone));

/** The venue asked not to be contacted. */
export const isOptedOut = (venue: Pick<Partial<IVenueDocument>, 'crm'>): boolean =>
  venue.crm?.status === 'do_not_contact';

export interface IContactSighting {
  kind: ContactKind;
  value: string;
  origin: ContactOrigin;
  url?: string;
}

/**
 * Where each stored phone and e-mail was seen, and when. Sightings of values
 * the venue does not keep are ignored, and records of values it no longer
 * keeps are dropped. A value nobody has recorded a source for stays without
 * one: a guessed source is worse than none when someone asks.
 */
export function mergeContactSources(
  previous: IContactSource[] | undefined,
  sightings: IContactSighting[],
  contacts: { phone_numbers?: string[]; emails?: string[] },
  now = new Date()
): IContactSource[] {
  const kept = { phone: new Set(contacts.phone_numbers), email: new Set(contacts.emails) };
  const merged = new Map<string, IContactSource>();
  const key = (row: IContactSighting): string => [row.kind, row.value, row.origin].join('\n');

  for (const { kind, value, origin, url, first_seen_at, last_seen_at } of previous || []) {
    const row = { kind, value, origin, url, first_seen_at, last_seen_at };
    if (kept[kind].has(value)) merged.set(key(row), row);
  }
  for (const seen of sightings) {
    if (!kept[seen.kind].has(seen.value)) continue;
    const before = merged.get(key(seen));
    merged.set(key(seen), {
      ...seen,
      url: seen.url || before?.url,
      first_seen_at: before?.first_seen_at || now,
      last_seen_at: now,
    });
  }
  return Array.from(merged.values());
}
