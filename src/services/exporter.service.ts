import { create } from 'xmlbuilder2';
import { IVenueDocument } from '../models/Venue';
import { config } from '../config';
import { isOptedOut, phoneType } from './contactPolicy';

export type ExportFormat = 'json' | 'xml' | 'csv' | 'menu_csv';
export const EXPORT_FORMATS: ExportFormat[] = ['json', 'xml', 'csv', 'menu_csv'];

/**
 * Export engine producing the schemas defined in the specification:
 *  - JSON: the §3.1 MongoDB document shape
 *  - XML : the §3.2 `<placefind_export>` schema
 *  - CSV : flat lead-list for sales/CRM import
 *  - menu_csv: one row per product, for price work and menu imports
 */
export class ExporterService {
  private static money(value: number | undefined): string {
    return (value ?? 0).toFixed(2);
  }

  private static formatUrl(url?: string): string | undefined {
    if (!url) return undefined;
    // A path-only link is useless once the file leaves this server.
    const base = config.cdnBaseUrl || config.publicBaseUrl;
    return url.startsWith('/') && base ? `${base}${url}` : url;
  }

  private static normalizeCurrency(raw?: string): string {
    if (!raw || typeof raw !== 'string') return 'TRY';
    const trimmed = raw.trim().toUpperCase();
    if (trimmed === 'TL' || trimmed === 'TRY' || trimmed === '₺') return 'TRY';
    if (trimmed === 'EUR' || trimmed === '€') return 'EUR';
    if (trimmed === 'USD' || trimmed === '$') return 'USD';
    if (trimmed === 'GBP' || trimmed === '£') return 'GBP';
    return trimmed || 'TRY';
  }

  /** §3.1 document shape, with lat/lng echoed for convenience. */
  public static venueToObject(venue: IVenueDocument): Record<string, any> {
    const plainVenue = (venue as any).toObject ? (venue as any).toObject({ getters: true, virtuals: true }) : venue;
    const menuCurrency = ExporterService.normalizeCurrency(plainVenue.menu?.currency);

    return {
      id: String(plainVenue._id || venue._id),
      google_place_id: plainVenue.google_place_id,
      name: plainVenue.name,
      primary_type: plainVenue.primary_type,
      rating: plainVenue.rating,
      user_ratings_total: plainVenue.user_ratings_total,
      price_level: plainVenue.price_level,
      // Venues ingested from a URL may have no coordinates; the key stays
      // present but null so consumers can tell "unknown" from "0, 0".
      location:
        plainVenue.location?.coordinates && plainVenue.location.coordinates.length === 2
          ? {
              type: 'Point',
              coordinates: plainVenue.location.coordinates,
              latitude: plainVenue.location.coordinates[1],
              longitude: plainVenue.location.coordinates[0],
            }
          : null,
      address: {
        formatted: plainVenue.address?.formatted,
        country: plainVenue.address?.country,
        city: plainVenue.address?.city,
        district: plainVenue.address?.district,
        neighborhood: plainVenue.address?.neighborhood,
        postal_code: plainVenue.address?.postal_code,
      },
      contacts: {
        ...this.reachableContacts(plainVenue),
        website_url: plainVenue.contacts?.website_url,
        social_media: plainVenue.contacts?.social_media || {},
      },
      digital_presence: {
        has_website: plainVenue.digital_presence?.has_website ?? false,
        has_qr_menu: plainVenue.digital_presence?.has_qr_menu ?? false,
        qr_menu_provider: plainVenue.digital_presence?.qr_menu_provider,
        qr_menu_url: plainVenue.digital_presence?.qr_menu_url,
        supports_online_ordering: plainVenue.digital_presence?.supports_online_ordering ?? false,
        ordering_channels: plainVenue.digital_presence?.ordering_channels || [],
      },
      photos: (plainVenue.photos || []).map((photo: any) => ({
        ...photo,
        webp_image_url: this.formatUrl(photo.webp_image_url),
      })),
      menu: {
        currency: menuCurrency,
        updated_at: plainVenue.menu?.updated_at,
        source_url: plainVenue.menu?.source_url,
        extraction_method: plainVenue.menu?.extraction_method,
        categories: (plainVenue.menu?.categories || []).map((category: any) => ({
          category_id: category.category_id,
          name: category.name,
          items: (category.items || []).map((item: any) => ({
            item_id: item.item_id,
            name: item.name,
            description: item.description,
            price: item.price,
            currency: ExporterService.normalizeCurrency(item.currency || menuCurrency),
            original_image_url: item.original_image_url,
            webp_image_url: this.formatUrl(item.webp_image_url),
            is_available: item.is_available,
            allergens: item.allergens,
            variants: item.variants,
          })),
        })),
      },
      // Optional enrichment beyond the specification schema.
      categories: plainVenue.categories,
      opening_hours: plainVenue.opening_hours,
      payment_methods: plainVenue.payment_methods,
      languages: plainVenue.languages,
      location_precision: plainVenue.location_precision,
      lead: plainVenue.lead,
      crm: plainVenue.crm,
      plus_code: plainVenue.plus_code,
      source_ids: plainVenue.source_ids,
      data_source: plainVenue.data_source,
      provider: plainVenue.provider,
      created_at: plainVenue.created_at,
      updated_at: plainVenue.updated_at,
    };
  }

  /** An export feeds call and mailing lists, so a venue that opted out leaves without its numbers. */
  private static reachableContacts(venue: Partial<IVenueDocument>) {
    const { phone_numbers = [], emails = [], sources = [] } = (!isOptedOut(venue) && venue.contacts) || {};
    return { phone_numbers, emails, sources };
  }

  public static toJSON(venue: IVenueDocument): string {
    return this.manyToJSON([venue]);
  }

  public static toSingleJSON(venue: IVenueDocument): string {
    return JSON.stringify(this.venueToObject(venue), null, 2);
  }

  public static manyToJSON(venues: IVenueDocument[]): string {
    return JSON.stringify(
      {
        status: 'success',
        generated_at: new Date().toISOString(),
        count: venues.length,
        venues: venues.map((venue) => this.venueToObject(venue)),
      },
      null,
      2
    );
  }

  public static toXML(venue: IVenueDocument): string {
    return this.manyToXML([venue]);
  }

  /** Builds the §3.2 `<placefind_export>` document for one or many venues. */
  public static manyToXML(venues: IVenueDocument[]): string {
    const root = create({ version: '1.0', encoding: 'UTF-8' }).ele('placefind_export', {
      generated_at: new Date().toISOString(),
      count: String(venues.length),
    });

    for (const venue of venues) {
      const venueNode = root.ele('venue', { id: String(venue._id) });

      venueNode.ele('google_place_id').txt(venue.google_place_id).up();
      venueNode.ele('name').txt(venue.name).up();
      venueNode.ele('primary_type').txt(venue.primary_type || '').up();
      if (venue.rating !== undefined) venueNode.ele('rating').txt(String(venue.rating)).up();

      const coordinates = venue.location?.coordinates;
      const locationNode = venueNode.ele(
        'location',
        coordinates ? { lat: String(coordinates[1]), lng: String(coordinates[0]) } : {}
      );
      if (venue.address?.formatted) locationNode.ele('address').txt(venue.address.formatted).up();
      locationNode.ele('city').txt(venue.address?.city || '').up();
      locationNode.ele('district').txt(venue.address?.district || '').up();
      if (venue.address?.country) locationNode.ele('country').txt(venue.address.country).up();
      locationNode.up();

      const contactsNode = venueNode.ele('contacts');
      const { phone_numbers, emails } = this.reachableContacts(venue);
      for (const email of emails) contactsNode.ele('email').txt(email).up();
      for (const phone of phone_numbers) contactsNode.ele('phone', { type: phoneType(phone) || 'other' }).txt(phone).up();
      if (venue.contacts?.website_url) contactsNode.ele('website').txt(venue.contacts.website_url).up();
      const social = venue.contacts?.social_media || {};
      for (const [platform, url] of Object.entries(social)) {
        if (url) contactsNode.ele('social', { platform }).txt(String(url)).up();
      }
      contactsNode.up();

      const presence = venue.digital_presence;
      const presenceNode = venueNode.ele('digital_presence');
      presenceNode.ele('has_website').txt(String(presence?.has_website ?? false)).up();
      presenceNode.ele('has_qr_menu').txt(String(presence?.has_qr_menu ?? false)).up();
      presenceNode.ele('qr_provider').txt(presence?.qr_menu_provider || '').up();
      if (presence?.qr_menu_url) presenceNode.ele('qr_menu_url').txt(presence.qr_menu_url).up();
      presenceNode
        .ele('supports_online_ordering')
        .txt(String(presence?.supports_online_ordering ?? false))
        .up();
      for (const channel of presence?.ordering_channels || []) {
        presenceNode.ele('ordering_channel', { name: channel.name || '' }).txt(channel.url || '').up();
      }
      presenceNode.up();

      // Additive enrichment nodes; the spec §3.2 elements above are unchanged.
      if (venue.categories?.length) {
        const categoriesNode = venueNode.ele('categories');
        for (const category of venue.categories) categoriesNode.ele('category').txt(category).up();
        categoriesNode.up();
      }
      if (venue.opening_hours?.weekday_text?.length) {
        const hoursNode = venueNode.ele('opening_hours');
        for (const day of venue.opening_hours.weekday_text) hoursNode.ele('day').txt(day).up();
        hoursNode.up();
      }
      if (venue.plus_code) venueNode.ele('plus_code').txt(venue.plus_code).up();
      if (venue.data_source) venueNode.ele('data_source').txt(venue.data_source).up();

      const menuNode = venueNode.ele('menu', {
        currency: this.normalizeCurrency(venue.menu?.currency),
      });
      for (const category of venue.menu?.categories || []) {
        const categoryNode = menuNode.ele('category', { name: category.name, id: category.category_id });
        for (const item of category.items || []) {
          const itemNode = categoryNode.ele('item', { id: item.item_id });
          itemNode.ele('name').txt(item.name).up();
          if (item.description) itemNode.ele('description').txt(item.description).up();
          itemNode.ele('price').txt(this.money(item.price)).up();
          for (const allergen of item.allergens || []) {
            itemNode.ele('allergen').txt(allergen).up();
          }
          for (const variant of item.variants || []) {
            itemNode.ele('variant', { name: variant.name }).txt(this.money(variant.price)).up();
          }
          if (item.webp_image_url) itemNode.ele('image_webp').txt(this.formatUrl(item.webp_image_url)!).up();
          itemNode.ele('is_available').txt(String(item.is_available ?? true)).up();
          itemNode.up();
        }
        categoryNode.up();
      }
      menuNode.up();
      venueNode.up();
    }

    // Control characters scraped off a page are illegal in XML 1.0.
    return root.end({ prettyPrint: true }).replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '');
  }

  private static csvCell(value: unknown): string {
    let text = value === undefined || value === null ? '' : String(value);
    // Neutralise formula injection, but leave plain numbers and phone numbers
    // alone: "+90216..." and "-33.4" are data, not formulas.
    if (/^[=+\-@\t\r]/.test(text) && !/^[+-]?\d[\d.]*( \| \+?\d+)*$/.test(text)) {
      text = `'${text}`;
    }
    return /[",\r\n;]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  }

  /** One row per product across every venue. */
  public static manyToMenuCSV(venues: IVenueDocument[]): string {
    const headers = [
      'venue_id', 'venue', 'city', 'district', 'category', 'item', 'description',
      'price', 'currency', 'variants', 'allergens', 'is_available', 'image',
    ];
    const rows = venues.flatMap((venue) =>
      (venue.menu?.categories || []).flatMap((category) =>
        (category.items || []).map((item) =>
          [
            String(venue._id),
            venue.name,
            venue.address?.city,
            venue.address?.district,
            category.name,
            item.name,
            item.description,
            // 0 means the source printed no price, not that the item is free.
            item.price || '',
            this.normalizeCurrency(item.currency || venue.menu?.currency),
            (item.variants || []).map((v) => `${v.name}: ${v.price}`).join(' | '),
            (item.allergens || []).join(' | '),
            item.is_available ?? true,
            this.formatUrl(item.webp_image_url || item.original_image_url),
          ]
            .map(this.csvCell)
            .join(',')
        )
      )
    );
    return `\ufeff${headers.join(',')}\n${rows.join('\n')}`;
  }

  /** Flat CSV lead list - one row per venue. */
  public static manyToCSV(venues: IVenueDocument[]): string {
    const headers = [
      'id',
      'google_place_id',
      'name',
      'primary_type',
      'rating',
      'user_ratings_total',
      'latitude',
      'longitude',
      'city',
      'district',
      'address',
      'phones',
      'emails',
      'website',
      'instagram',
      'has_website',
      'has_qr_menu',
      'qr_menu_provider',
      'qr_menu_url',
      'supports_online_ordering',
      'menu_categories',
      'menu_items',
      'data_source',
      'provider',
      'categories',
      'plus_code',
      'postal_code',
      'opening_hours',
      'lead_score',
      'crm_status',
      'crm_tags',
      'crm_notes',
      'mobile_phones',
      'other_phones',
      'contact_sources',
    ];

    const rows = venues.map((venue) => {
      const categories = venue.menu?.categories || [];
      const itemCount = categories.reduce((sum, c) => sum + (c.items?.length || 0), 0);
      const { phone_numbers, emails, sources } = this.reachableContacts(venue);

      return [
        String(venue._id),
        venue.google_place_id,
        venue.name,
        venue.primary_type,
        venue.rating,
        venue.user_ratings_total,
        venue.location?.coordinates?.[1],
        venue.location?.coordinates?.[0],
        venue.address?.city,
        venue.address?.district,
        venue.address?.formatted,
        phone_numbers.join(' | '),
        emails.join(' | '),
        venue.contacts?.website_url,
        venue.contacts?.social_media?.instagram,
        venue.digital_presence?.has_website,
        venue.digital_presence?.has_qr_menu,
        venue.digital_presence?.qr_menu_provider,
        venue.digital_presence?.qr_menu_url,
        venue.digital_presence?.supports_online_ordering,
        categories.length,
        itemCount,
        venue.data_source,
        venue.provider,
        (venue.categories || []).join(' | '),
        venue.plus_code,
        venue.address?.postal_code,
        (venue.opening_hours?.weekday_text || []).join(' | '),
        venue.lead?.score,
        venue.crm?.status,
        (venue.crm?.tags || []).join(' | '),
        venue.crm?.notes,
        phone_numbers.filter((phone) => phoneType(phone) === 'mobile').join(' | '),
        phone_numbers.filter((phone) => phoneType(phone) !== 'mobile').join(' | '),
        sources
          .map((s) => [s.origin, s.url, s.first_seen_at.toISOString().slice(0, 10), s.value].filter(Boolean).join(' '))
          .join(' | '),
      ]
        .map(this.csvCell)
        .join(',');
    });

    // BOM keeps Turkish characters intact when opened in Excel.
    return `﻿${headers.join(',')}\n${rows.join('\n')}`;
  }
}
