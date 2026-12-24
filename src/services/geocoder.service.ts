import axios from 'axios';
import { sleep } from './browser';
import { Area } from './scanPlan';

export interface IGeocodeQuery {
  address?: string;
  neighborhood?: string;
  district?: string;
  city?: string;
}

export interface IGeocodeResult {
  lat: number;
  lng: number;
  /**
   * 'address' is the venue's street; 'area' is only the centre of its
   * neighbourhood or district and must not be presented as its position.
   */
  precision: 'address' | 'area';
}

export class GeocoderService {
  private static cache = new Map<string, { lat: number; lng: number } | null>();
  private static queue: Promise<unknown> = Promise.resolve();

  /**
   * Geocodes an address with OpenStreetMap Nominatim, falling back to its
   * neighbourhood, then its district. It stops there: a city centroid would
   * stack every unlocated venue on one point and corrupt radius queries.
   */
  public static async geocode(query: IGeocodeQuery): Promise<IGeocodeResult | undefined> {
    const { address, neighborhood, district, city } = query;
    const candidates: Array<{ q: string; precision: IGeocodeResult['precision'] }> = [];

    if (address) {
      // Remove door numbers, slashes, and noise for better geocoding match
      const cleaned = address
        .replace(/no:\s*\d+[a-z]?/i, '')
        .replace(/[\/\\()]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      // Without a street, the "address" is itself just an area name.
      const hasStreet = /\b(cd|cad|caddesi|sk|sok|sokak|sokağı|blv|bulvar[ıi]?|street|st|avenue|ave|road|rd)\b/i.test(cleaned);
      if (cleaned) candidates.push({ q: cleaned, precision: hasStreet ? 'address' : 'area' });
    }
    if (neighborhood && district && city) {
      candidates.push({ q: `${neighborhood}, ${district}, ${city}`, precision: 'area' });
    }
    if (district && city) candidates.push({ q: `${district}, ${city}`, precision: 'area' });

    for (const { q, precision } of candidates) {
      const point = await this.lookup(q);
      if (point) return { ...point, precision };
    }
    return undefined;
  }

  /**
   * Centre of a place and, when OpenStreetMap has one, its outline. A district
   * is not a circle: without the outline a scan of Çankaya returns Altındağ.
   */
  public static async locateArea(
    place: string
  ): Promise<{ lat: number; lng: number; area?: Area } | undefined> {
    const run = this.queue.then(async () => {
      const response = await axios.get('https://nominatim.openstreetmap.org/search', {
        params: {
          q: place, format: 'json', limit: 5, countrycodes: 'tr',
          polygon_geojson: 1, polygon_threshold: 0.001,
        },
        headers: { 'User-Agent': 'PlaceFindSaaS/1.0 (Venue Intelligence Platform)' },
        timeout: 15000,
      });
      const rows: any[] = Array.isArray(response.data) ? response.data : [];
      const outlined = rows.find(
        (row) => row.class === 'boundary' && /Polygon$/.test(row.geojson?.type || '')
      );
      // The town's own point is its centre of life; an outline's is mere geometry.
      const row = rows.find((entry) => entry.class === 'place') || outlined || rows[0];
      if (!row) return undefined;
      const { type, coordinates } = outlined?.geojson || {};
      return {
        lat: parseFloat(row.lat),
        lng: parseFloat(row.lon),
        area: type === 'Polygon' ? [coordinates] : type === 'MultiPolygon' ? coordinates : undefined,
      };
    });
    this.queue = run.catch(() => undefined).then(() => sleep(1100));
    return run;
  }

  private static async lookup(q: string): Promise<{ lat: number; lng: number } | null> {
    const cached = this.cache.get(q);
    if (cached !== undefined) return cached;

    // Nominatim's usage policy allows one request per second.
    const run = this.queue.then(async () => {
      try {
        const response = await axios.get('https://nominatim.openstreetmap.org/search', {
          params: { q, format: 'json', limit: 1 },
          headers: { 'User-Agent': 'PlaceFindSaaS/1.0 (Venue Intelligence Platform)' },
          timeout: 4000,
        });
        const item = Array.isArray(response.data) ? response.data[0] : undefined;
        const lat = parseFloat(item?.lat);
        const lng = parseFloat(item?.lon);
        const valid = Math.abs(lat) <= 90 && Math.abs(lng) <= 180;

        if (this.cache.size > 5000) this.cache.clear();
        this.cache.set(q, valid ? { lat, lng } : null);
        return valid ? { lat, lng } : null;
      } catch {
        return null; // A network error is not an answer, so it is not cached.
      }
    });
    this.queue = run.then(() => sleep(1100));
    return run;
  }
}
