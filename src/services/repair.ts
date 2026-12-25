import { Venue } from '../models/Venue';
import { isListingSite, listingContacts, splitUnpricedMenu } from './dataQuality';
import { parseTurkishAddress } from './mapsParser';
import { scoreLead } from './leadScore';
import { mergeContactSources } from './contactPolicy';

/**
 * Corrects rows written before the matching extraction bugs were fixed.
 * Every rule selects only rows that still carry the defect, so it is a no-op
 * from the second start on. Hand-corrected fields are never touched.
 */
export async function repairStoredVenues(): Promise<number> {
  const rows = await Venue.find({
    $or: [
      { 'address.city': /^.?$/ },
      { 'address.district': /\d{5}/ },
      { name: /\?$/, data_source: 'web_menu' },
      { 'digital_presence.has_website': true, 'contacts.website_url': { $exists: true } },
      { data_source: 'maps_scraper', 'menu.categories.0': { $exists: true } },
    ],
  });

  let repaired = 0;
  for (const venue of rows) {
    const manual = new Set(venue.manual_fields || []);
    const website = venue.contacts?.website_url;

    if (/^.?$/.test(venue.address.city ?? 'ok') || /\d{5}/.test(venue.address.district || '')) {
      const parts = parseTurkishAddress(venue.address.formatted);
      venue.set('address.city', parts.city);
      venue.set('address.district', parts.district);
    }
    if (/\?$/.test(venue.name) && !manual.has('name') && website) {
      try {
        // Named after its host, the next refresh reads the name off the page.
        venue.name = new URL(website).hostname.replace(/^www\./i, '');
      } catch { /* malformed address: keep the name */ }
    }
    if (venue.digital_presence.has_website && isListingSite(website)) {
      venue.set('digital_presence.has_website', false);
      if (venue.data_source === 'web_menu') {
        const kept = listingContacts(venue.contacts.emails || []);
        if (!manual.has('contacts.phone_numbers')) venue.set('contacts.phone_numbers', []);
        if (!manual.has('contacts.emails')) venue.set('contacts.emails', kept);
        venue.set('contacts.social_media', {});
        venue.set('contacts.sources', mergeContactSources(venue.contacts.sources, [], venue.contacts));
      }
    }
    if (venue.data_source === 'maps_scraper') {
      const { categories, photos } = splitUnpricedMenu(
        venue.toObject().menu?.categories || [],
        venue.menu?.extraction_method === 'instagram_posts'
      );
      if (!categories.length) {
        venue.set('menu.categories', []);
        if (!venue.photos?.length) venue.set('photos', photos);
      }
    }

    if (!venue.isModified()) continue;
    venue.set('lead', scoreLead(venue, venue.lead?.reasons?.includes('website_down')));
    await venue.save({ timestamps: false });
    repaired++;
  }
  return repaired;
}
