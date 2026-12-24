import { IMenuCategory, IVenuePhoto } from '../models/Venue';

/** Social profiles, marketplaces and directories: a listing, not the venue's site. */
const LISTING_SITE =
  /^https?:\/\/([\w-]+\.)*(instagram|facebook|linktr|tiktok|yemeksepeti|getir|getiryemek|trendyol|tgoyemek|hepsiburada|migrosyemek|google|goo|g|tripadvisor|foursquare|zomato)\.(com|ee|gl|page|co|com\.tr)(\/|\?|$)/i;
const MARKETPLACE =
  /^https?:\/\/([\w-]+\.)*(yemeksepeti|getir|getiryemek|trendyol|tgoyemek|hepsiburada|migrosyemek)\.com(\/|\?|$)/i;
/** Search and map pages describe many venues or none; nothing to read there. */
const SEARCH_PAGE = /^https?:\/\/([\w-]+\.)*(google\.[a-z.]+|goo\.gl|g\.page)(\/|\?|$)/i;

export const isListingSite = (url?: string): boolean => LISTING_SITE.test(url || '');
export const isMarketplace = (url?: string): boolean => MARKETPLACE.test(url || '');
export const isSearchPage = (url?: string): boolean => SEARCH_PAGE.test(url || '');

/**
 * A marketplace page prints the marketplace's own call centre. The one address
 * on it that belongs to the seller is its registered e-mail (KEP).
 */
export const listingContacts = (emails: string[]): string[] => emails.filter((mail) => /\.kep\.tr$/i.test(mail));

/**
 * Pages found through Maps are unvetted: Instagram captions, site-builder
 * feature lists and directory neighbours all look like products. A price is
 * what tells a menu apart, so without a few of them the "menu" is discarded and
 * only its pictures are kept.
 */
export function splitUnpricedMenu(categories: IMenuCategory[], captionsOnly = false): {
  categories: IMenuCategory[];
  photos: IVenuePhoto[];
} {
  const items = categories.flatMap((category) => category.items);
  const priced = items.filter((item) => item.price > 0).length;
  // A caption with a price is an advert, and one or two prices on a page are a
  // campaign or a stray number, not a menu.
  const kept = captionsOnly || priced < 3 ? [] : categories;
  const photos = kept === categories ? [] : items
    .filter((item) => item.webp_image_url && !item.price)
    .slice(0, 6)
    .map(({ original_image_url, webp_image_url }) => ({ original_image_url, webp_image_url }));
  return { categories: kept, photos };
}
