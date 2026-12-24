import axios from 'axios';
import { config } from '../config';
import { ApiError } from '../middleware/error';
import { ImageService, IWebPResult } from './image.service';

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
  width: number;
  height: number;
  license: string;
  is_free: boolean;
  webp?: IWebPResult;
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
   * Searches photos on Unsplash and optionally converts/downloads them to WebP.
   * Includes smart translation fallback (e.g. salata -> salad) and parallel processing.
   */
  public static async searchAndProcess(options: {
    query: string;
    count?: number;
    orientation?: string;
    convertWebp?: boolean;
  }): Promise<IUnsplashSearchResponse> {
    const accessKey = this.getAccessKey();
    const query = options.query.trim();
    const count = Math.min(Math.max(options.count || 10, 1), 30);
    const orientation = options.orientation && ['landscape', 'portrait', 'squarish'].includes(options.orientation)
      ? options.orientation
      : undefined;
    const convertWebp = options.convertWebp !== false;

    // Normalize for directory name and translation check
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

    // Kategori klasör adını normalize et
    const category = query
      .toLocaleLowerCase('tr')
      .replace(/ğ/g, 'g')
      .replace(/ü/g, 'u')
      .replace(/ş/g, 's')
      .replace(/ı/g, 'i')
      .replace(/ö/g, 'o')
      .replace(/ç/g, 'c')
      .replace(/[^a-z0-9_-]/g, '_')
      .replace(/_+/g, '_')
      .replace(/^_|_$/g, '')
      .slice(0, 60) || 'kategori';

    const prefix = category.slice(0, 20);

    // ── STRICT FREE LICENSE FILTER ──────────────────────────────────────────
    // Filter out sponsored advertisements and paid Unsplash+ items
    const cleanResults = results.filter((item: any) => {
      if (item.sponsorship) return false;
      if (item.premium === true || item.plus === true) return false;
      return true;
    }).slice(0, count);

    // Parallel WebP conversion using Promise.all for fast processing
    const photos: IUnsplashPhotoResult[] = await Promise.all(
      cleanResults.map(async (item: any) => {
        const originalUrl = item.urls.regular || item.urls.full || item.urls.raw;
        const previewUrl = item.urls.small || item.urls.thumb || originalUrl;

        let webpResult: IWebPResult | undefined;
        if (convertWebp) {
          try {
            webpResult = await ImageService.convert(originalUrl, prefix, category);
          } catch (err) {
            console.warn(`WebP conversion failed for Unsplash photo ${item.id}:`, err);
          }
        }

        return {
          id: item.id,
          alt_description: item.alt_description || item.description || null,
          description: item.description || null,
          photographer: {
            name: item.user?.name || 'Bilinmiyor',
            username: item.user?.username || '',
            link: item.user?.links?.html || 'https://unsplash.com',
          },
          unsplash_url: item.links?.html || `https://unsplash.com/photos/${item.id}`,
          original_url: originalUrl,
          preview_url: previewUrl,
          width: item.width,
          height: item.height,
          license: 'Unsplash Free (Ticari ve Kişisel Kullanım %100 Ücretsiz)',
          is_free: true,
          webp: webpResult,
        };
      })
    );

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
}
