import axios from 'axios';
import { config } from '../config';
import { ApiError } from '../middleware/error';

/** Links back to Unsplash must name the application they come from. */
const withReferral = (url: string): string => {
  const target = new URL(url);
  target.searchParams.set('utm_source', 'placefind');
  target.searchParams.set('utm_medium', 'referral');
  return target.href;
};

/** The access key is sent along, so only Unsplash's own endpoint may be called. */
export const isDownloadLocation = (value: unknown): value is string => {
  if (typeof value !== 'string' || !URL.canParse(value)) return false;
  const url = new URL(value);
  return url.origin === 'https://api.unsplash.com' && !url.username && !url.password && /^\/photos\/[\w-]+\/download$/.test(url.pathname);
};

export interface IUnsplashPhotoResult {
  id: string;
  alt_description: string | null;
  description: string | null;
  photographer: {
    name: string;
    username: string;
    link: string;
  };
  unsplash_url: string;
  original_url: string;
  preview_url: string;
  download_location: string | null;
  width: number;
  height: number;
  license: string;
  is_free: boolean;
}

export interface IUnsplashSearchResponse {
  query: string;
  translated_query?: string;
  total_found: number;
  returned_count: number;
  remaining_quota: number | null;
  quota_limit: number | null;
  photos: IUnsplashPhotoResult[];
}

/**
 * Common Turkish restaurant/food terms translated to English tags for Unsplash.
 * Unsplash is an English-first database; queries like 'salata' return 0 results
 * while 'salad' returns 10,000+ results.
 */
const TR_TO_EN_DICTIONARY: Record<string, string> = {
  salata: 'salad',
  makarna: 'pasta',
  tatlı: 'dessert',
  tatli: 'dessert',
  kahve: 'coffee',
  çay: 'tea',
  cay: 'tea',
  tavuk: 'chicken',
  balık: 'fish',
  balik: 'fish',
  köfte: 'meatballs',
  kofte: 'meatballs',
  çorba: 'soup',
  corba: 'soup',
  kahvaltı: 'breakfast',
  kahvalti: 'breakfast',
  dondurma: 'ice cream',
  et: 'steak',
  ekmek: 'bread',
  peynir: 'cheese',
  börek: 'pastry',
  borek: 'pastry',
  pasta: 'cake',
  patates: 'french fries',
  meyve: 'fruit',
  sebze: 'vegetables',
  sandviç: 'sandwich',
  sandvic: 'sandwich',
  pilav: 'rice',
  meze: 'appetizers',
  kebap: 'kebab',
  kebab: 'kebab',
  döner: 'shawarma doner',
  doner: 'shawarma doner',
  pide: 'flatbread',
  lahmacun: 'turkish pizza',
  su: 'water',
  bira: 'beer',
  şarap: 'wine',
  sarap: 'wine',
  kokteyl: 'cocktail',
  limonata: 'lemonade',
  kurabiye: 'cookies',
  çikolata: 'chocolate',
  cikolata: 'chocolate',
  hamburger: 'burger',
};

export class UnsplashService {
  private static readonly API_BASE = 'https://api.unsplash.com';

  private static getAccessKey(): string {
    const key = config.unsplashAccessKey || process.env.UNSPLASH_ACCESS_KEY;
    if (!key) {
      throw new ApiError(
        503,
        'Unsplash API Access Key tanımlanmamış. Lütfen .env dosyasına UNSPLASH_ACCESS_KEY ekleyin.'
      );
    }
    return key;
  }

  /**
   * Searches photos on Unsplash, retrying a known Turkish food term in English
   * (e.g. salata -> salad).
   */
  public static async searchAndProcess(options: {
    query: string;
    count?: number;
    orientation?: string;
  }): Promise<IUnsplashSearchResponse> {
    const accessKey = this.getAccessKey();
    const query = options.query.trim();
    const count = Math.min(Math.max(options.count || 10, 1), 30);
    const orientation = options.orientation && ['landscape', 'portrait', 'squarish'].includes(options.orientation)
      ? options.orientation
      : undefined;

    // Normalize for the translation check
    const normalizedLower = query.toLocaleLowerCase('tr').trim();
    const translated = TR_TO_EN_DICTIONARY[normalizedLower];

    let effectiveQuery = query;
    let usedTranslation = false;

    // Buffer query count to account for filtered-out sponsored ads
    const perPage = Math.min(30, Math.max(15, count + 8));

    const executeApiCall = async (q: string) => {
      const params: Record<string, any> = {
        query: q,
        per_page: perPage,
        page: 1,
      };
      if (orientation) params.orientation = orientation;

      return await axios.get(`${this.API_BASE}/search/photos`, {
        params,
        headers: {
          Authorization: `Client-ID ${accessKey}`,
          'Accept-Version': 'v1',
        },
        timeout: 15000,
      });
    };

    let response: any;
    try {
      response = await executeApiCall(effectiveQuery);
    } catch (err: any) {
      if (err.response?.status === 403 || err.response?.status === 429) {
        throw new ApiError(
          429,
          'Unsplash saatlik istek kotanız (50/50) doldu. Unsplash kota sıfırlaması her saat başı otomatik yapılır.'
        );
      }
      if (err.response?.status === 401) {
        throw new ApiError(502, 'Unsplash API anahtarı (Access Key) geçersiz.');
      }
      throw err;
    }

    let results = response.data?.results || [];

    // Fallback: If original query returned 0 results and we have an English translation, try it!
    if (results.length === 0 && translated && translated !== normalizedLower) {
      try {
        console.log(`[Unsplash] '${query}' için sonuç bulunamadı, '${translated}' ile aranıyor...`);
        const fallbackResponse = await executeApiCall(translated);
        if (fallbackResponse.data?.results?.length > 0) {
          response = fallbackResponse;
          results = fallbackResponse.data.results;
          effectiveQuery = translated;
          usedTranslation = true;
        }
      } catch (_) {
        // Fallback error ignored, use original response
      }
    }

    const remainingQuota = response.headers['x-ratelimit-remaining']
      ? parseInt(response.headers['x-ratelimit-remaining'], 10)
      : null;
    const quotaLimit = response.headers['x-ratelimit-limit']
      ? parseInt(response.headers['x-ratelimit-limit'], 10)
      : null;

    // ── STRICT FREE LICENSE FILTER ──────────────────────────────────────────
    // Filter out sponsored advertisements and paid Unsplash+ items
    const cleanResults = results.filter((item: any) => {
      if (item.sponsorship) return false;
      if (item.premium === true || item.plus === true) return false;
      return true;
    }).slice(0, count);

    // The API guidelines require the photos to be shown from Unsplash's own
    // addresses, so nothing is copied to this server.
    const photos: IUnsplashPhotoResult[] = cleanResults.map((item: any) => {
      const originalUrl = item.urls.regular || item.urls.full || item.urls.raw;
      return {
        id: item.id,
        alt_description: item.alt_description || item.description || null,
        description: item.description || null,
        photographer: {
          name: item.user?.name || 'Bilinmiyor',
          username: item.user?.username || '',
          link: withReferral(item.user?.links?.html || 'https://unsplash.com'),
        },
        unsplash_url: withReferral(item.links?.html || `https://unsplash.com/photos/${item.id}`),
        original_url: originalUrl,
        preview_url: item.urls.small || item.urls.thumb || originalUrl,
        download_location: item.links?.download_location || null,
        width: item.width,
        height: item.height,
        license: 'Unsplash License',
        is_free: true,
      };
    });

    return {
      query,
      translated_query: usedTranslation ? effectiveQuery : undefined,
      total_found: response.data.total || 0,
      returned_count: photos.length,
      remaining_quota: remainingQuota,
      quota_limit: quotaLimit,
      photos,
    };
  }

  /** Tells Unsplash a photo was chosen, which its API guidelines require. */
  public static async trackDownload(location: unknown): Promise<void> {
    if (!isDownloadLocation(location)) throw new ApiError(400, 'Geçersiz Unsplash indirme adresi.');
    await axios.get(location, {
      headers: { Authorization: `Client-ID ${this.getAccessKey()}`, 'Accept-Version': 'v1' },
      timeout: 10000,
      maxRedirects: 0,
    });
  }
}
