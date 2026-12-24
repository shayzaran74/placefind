import { IVenueDocument } from '../models/Venue';

export type LeadReason =
  | 'no_qr_menu'
  | 'no_website'
  | 'website_down'
  | 'no_online_ordering'
  | 'has_phone'
  | 'has_email'
  | 'busy'
  | 'very_busy';

const WEIGHTS: Record<LeadReason, number> = {
  no_qr_menu: 40,
  no_website: 15,
  website_down: 15,
  no_online_ordering: 10,
  has_phone: 10,
  has_email: 10,
  busy: 8,
  very_busy: 15,
};

/**
 * How promising a venue is as a digital-menu customer, 0-100: what it lacks,
 * whether it can be reached, and how much traffic it has. The reasons travel
 * with the score so the number is never a black box.
 */
export function scoreLead(venue: Partial<IVenueDocument>, websiteDown = false): {
  score: number;
  reasons: LeadReason[];
} {
  const presence = venue.digital_presence;
  const reviews = venue.user_ratings_total || 0;
  const reasons: LeadReason[] = [];

  if (!presence?.has_qr_menu) reasons.push('no_qr_menu');
  if (!presence?.has_website) reasons.push('no_website');
  else if (websiteDown) reasons.push('website_down');
  if (!presence?.supports_online_ordering) reasons.push('no_online_ordering');
  if (venue.contacts?.phone_numbers?.length) reasons.push('has_phone');
  if (venue.contacts?.emails?.length) reasons.push('has_email');
  if (reviews >= 500) reasons.push('very_busy');
  else if (reviews >= 100) reasons.push('busy');

  return { score: reasons.reduce((sum, reason) => sum + WEIGHTS[reason], 0), reasons };
}
