import crypto from 'crypto';
import * as cheerio from 'cheerio';
import { IMenuCategory, IMenuItem } from '../models/Venue';
import { RenderService } from './render.service';
import { ImageService } from './image.service';

export interface IInstagramPost {
  code?: string;
  postUrl?: string;
  imageUrl: string;
  caption?: string;
  alt?: string;
  text: string;
  mediaType?: string;
}

export interface IInstagramUserMeta {
  username?: string;
  fullName?: string;
  biography?: string;
  profilePicUrl?: string;
  externalUrl?: string;
}

export interface IInstagramMatchResult {
  matched_items: number;
  images_converted: number;
  bytes_saved: number;
}

export class InstagramMatcherService {
  /**
   * Normalises Turkish text for fuzzy keyword matching.
   * "TEPSİ KEBABI 🔥" -> "tepsi kebabi"
   */
  public static normalizeText(text: string): string {
    if (!text) return '';
    return text
      .replace(/İ/g, 'i')
      .replace(/I/g, 'ı')
      .toLowerCase()
      .replace(/ğ/g, 'g')
      .replace(/ü/g, 'u')
      .replace(/ş/g, 's')
      .replace(/ö/g, 'o')
      .replace(/ç/g, 'c')
      .replace(/ı/g, 'i')
      .replace(/[^a-z0-9\s]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  /**
   * Extracts user metadata (username, fullName, biography, profilePicUrl) from Instagram HTML.
   */
  public static extractUserMetaFromHtml(html: string): IInstagramUserMeta {
    const meta: IInstagramUserMeta = {};
    if (!html) return meta;

    const $ = cheerio.load(html);

    const walk = (obj: any): void => {
      if (!obj || typeof obj !== 'object') return;
      if (Array.isArray(obj)) {
        for (const item of obj) walk(item);
        return;
      }

      if (obj.xig_user_by_username && typeof obj.xig_user_by_username === 'object') {
        const u = obj.xig_user_by_username;
        if (u.username && !meta.username) meta.username = String(u.username);
        if (u.full_name && !meta.fullName) meta.fullName = String(u.full_name);
        if (u.biography && !meta.biography) meta.biography = String(u.biography);
        if (u.profile_pic_url && !meta.profilePicUrl) meta.profilePicUrl = String(u.profile_pic_url);
        if (u.external_url && !meta.externalUrl) meta.externalUrl = String(u.external_url);
      }

      if (obj.username && obj.biography !== undefined && typeof obj.username === 'string') {
        if (!meta.username) meta.username = obj.username;
        if (obj.full_name && !meta.fullName) meta.fullName = String(obj.full_name);
        if (obj.biography && !meta.biography) meta.biography = String(obj.biography);
        if (obj.profile_pic_url && !meta.profilePicUrl) meta.profilePicUrl = String(obj.profile_pic_url);
      }

      for (const val of Object.values(obj)) {
        if (val && typeof val === 'object') walk(val);
      }
    };

    $('script[type="application/json"], script#__NEXT_DATA__').each((_, el) => {
      const raw = $(el).html();
      if (!raw || raw.length < 20) return;
      try {
        walk(JSON.parse(raw));
      } catch {}
    });

    return meta;
  }

  /**
   * Extracts structured Instagram posts (image URL, exact multi-line caption, accessibility alt text, shortcode)
   * directly from rendered Instagram HTML (both embedded Polaris/GraphQL JSON and DOM fallback).
   */
  public static extractPostsFromHtml(html: string, pageUrl?: string): IInstagramPost[] {
    if (!html) return [];

    const $ = cheerio.load(html);
    const posts: IInstagramPost[] = [];
    const seenImages = new Set<string>();
    const seenCodes = new Set<string>();

    const addStructuredNode = (node: any): void => {
      if (!node || typeof node !== 'object') return;

      const code: string | undefined =
        typeof node.code === 'string'
          ? node.code
          : typeof node.shortcode === 'string'
            ? node.shortcode
            : undefined;

      const captionText: string =
        typeof node.caption?.text === 'string'
          ? node.caption.text
          : typeof node.caption === 'string'
            ? node.caption
            : typeof node.edge_media_to_caption?.edges?.[0]?.node?.text === 'string'
              ? node.edge_media_to_caption.edges[0].node.text
              : '';

      const altText: string =
        typeof node.accessibility_caption === 'string' ? node.accessibility_caption : '';

      const primaryImageUrl: string =
        node.display_uri ||
        node.display_url ||
        node.image_versions2?.candidates?.[0]?.url ||
        node.thumbnail_src ||
        '';

      if (primaryImageUrl && typeof primaryImageUrl === 'string' && primaryImageUrl.startsWith('http')) {
        const cleanUrl = primaryImageUrl.replace(/&amp;/g, '&');
        if (!seenImages.has(cleanUrl) && (!code || !seenCodes.has(code))) {
          seenImages.add(cleanUrl);
          if (code) seenCodes.add(code);

          const combinedText = [captionText, altText].filter(Boolean).join('\n').trim();
          posts.push({
            code,
            postUrl: code ? `https://www.instagram.com/p/${code}/` : pageUrl,
            imageUrl: cleanUrl,
            caption: captionText.trim(),
            alt: altText.trim(),
            text: combinedText,
            mediaType: String(node.__typename || node.product_type || node.media_type || ''),
          });
        }
      }

      // Also check carousel children if present on single-post or detailed GraphQL payloads
      const carouselItems: any[] =
        node.carousel_media ||
        (Array.isArray(node.edge_sidecar_to_children?.edges)
          ? node.edge_sidecar_to_children.edges.map((e: any) => e?.node).filter(Boolean)
          : []);

      if (Array.isArray(carouselItems) && carouselItems.length > 1) {
        carouselItems.forEach((child, idx) => {
          const childImg =
            child?.display_uri ||
            child?.display_url ||
            child?.image_versions2?.candidates?.[0]?.url ||
            '';
          if (childImg && typeof childImg === 'string' && childImg.startsWith('http')) {
            const cleanChildUrl = childImg.replace(/&amp;/g, '&');
            if (!seenImages.has(cleanChildUrl)) {
              seenImages.add(cleanChildUrl);
              posts.push({
                code: code ? `${code}_${idx + 1}` : undefined,
                postUrl: code ? `https://www.instagram.com/p/${code}/?img_index=${idx + 1}` : pageUrl,
                imageUrl: cleanChildUrl,
                caption: captionText.trim(),
                alt: (child?.accessibility_caption || altText || '').trim(),
                text: [captionText, child?.accessibility_caption || altText].filter(Boolean).join('\n').trim(),
                mediaType: 'carousel_item',
              });
            }
          }
        });
      }
    };

    const walkJson = (obj: any): void => {
      if (!obj || typeof obj !== 'object') return;
      if (Array.isArray(obj)) {
        for (const item of obj) walkJson(item);
        return;
      }

      // Check standard Instagram GraphQL timeline connection structures
      const timelineConnections = [
        obj.polaris_ordered_timeline_connection,
        obj.xdt_api__v1__feed__user_timeline_graphql_connection,
        obj.edge_owner_to_timeline_media,
      ];
      for (const conn of timelineConnections) {
        if (conn && Array.isArray(conn.edges)) {
          for (const edge of conn.edges) {
            if (edge?.node) addStructuredNode(edge.node);
          }
        }
      }

      // Single post structures (e.g. /p/SHORTCODE/)
      if (obj.xdt_shortcode_media) addStructuredNode(obj.xdt_shortcode_media);
      if (obj.shortcode_media) addStructuredNode(obj.shortcode_media);
      if (Array.isArray(obj.items)) {
        for (const item of obj.items) {
          if (item && (item.code || item.pk) && (item.image_versions2 || item.display_uri || item.carousel_media)) {
            addStructuredNode(item);
          }
        }
      }

      // Generic Polaris media node check
      if (
        (obj.__isXIGPolarisMedia || obj.__typename?.startsWith('XIGPolaris') || obj.__typename?.startsWith('Graph')) &&
        (obj.display_uri || obj.display_url || obj.image_versions2)
      ) {
        addStructuredNode(obj);
      }

      for (const val of Object.values(obj)) {
        if (val && typeof val === 'object') walkJson(val);
      }
    };

    $('script[type="application/json"], script#__NEXT_DATA__, script.pf-captured-api').each((_, el) => {
      const raw = $(el).html();
      if (!raw || raw.length < 30) return;
      try {
        walkJson(JSON.parse(raw));
      } catch {}
    });

    // Fallback: if structured JSON nodes yielded nothing (or if extra DOM images exist), check DOM <img> elements
    const jsonTexts: string[] = [];
    const captionRegex = /"text"\s*:\s*"([^"]+)"/g;
    let m: RegExpExecArray | null;
    while ((m = captionRegex.exec(html)) !== null) {
      let txt = m[1];
      try {
        txt = JSON.parse(`"${txt}"`);
      } catch {
        txt = txt.replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
      }
      txt = txt.replace(/\\n/g, '\n').trim();
      if (txt.length >= 3 && !txt.includes('http') && !txt.includes('Meta AI')) {
        jsonTexts.push(txt);
      }
    }

    let textIdx = 0;
    $('img').each((_, imgEl) => {
      const $img = $(imgEl);
      const src = ($img.attr('src') || $img.attr('data-src') || '').replace(/&amp;/g, '&');
      const alt = ($img.attr('alt') || '').trim();
      if (
        src &&
        !seenImages.has(src) &&
        (src.includes('cdninstagram') || src.includes('fbcdn') || src.startsWith('http')) &&
        !src.includes('s150x150') &&
        !src.includes('profile_pic') &&
        !alt.toLowerCase().includes('profil resmi') &&
        !alt.toLowerCase().includes('profile picture')
      ) {
        seenImages.add(src);
        const pairedCaption = jsonTexts[textIdx] || '';
        if (pairedCaption) textIdx++;

        // Try to find parent <a href="/.../p/CODE/">
        const parentHref = $img.closest('a').attr('href') || '';
        const codeMatch = parentHref.match(/\/(?:p|reel)\/([A-Za-z0-9_-]+)/);
        const code = codeMatch ? codeMatch[1] : undefined;

        posts.push({
          code,
          postUrl: code ? `https://www.instagram.com/p/${code}/` : pageUrl,
          imageUrl: src,
          caption: pairedCaption,
          alt,
          text: [pairedCaption, alt].filter(Boolean).join('\n').trim(),
        });
      }
    });

    return posts;
  }

  /**
   * Extracts media posts (image URL + caption/text) from an Instagram profile or post page.
   */
  public static async fetchInstagramPosts(instagramUrl: string): Promise<IInstagramPost[]> {
    if (!instagramUrl || !instagramUrl.includes('instagram.com')) return [];

    try {
      console.log(`[InstagramMatcher] Rendering profile: ${instagramUrl}`);
      const rendered = await RenderService.render(instagramUrl);
      const html = rendered.html || '';
      const posts = this.extractPostsFromHtml(html, rendered.url || instagramUrl);
      console.log(`[InstagramMatcher] Extracted ${posts.length} Instagram media posts.`);
      return posts;
    } catch (error: any) {
      console.warn(`[InstagramMatcher] Failed to fetch Instagram profile (${instagramUrl}): ${error.message}`);
      return [];
    }
  }

  /**
   * Parses an Instagram post's caption & alt text into a clean product/post title,
   * full description (açıklama), category name, price, and hashtags.
   */
  public static parsePostContent(
    post: IInstagramPost,
    index: number
  ): {
    categoryName: string;
    title: string;
    description: string;
    price: number;
    tags: string[];
  } {
    // Strip boilerplate Instagram alt prefix like "Photo by @user on November 06, 2026."
    const cleanAlt = (post.alt || '')
      .replace(/^(?:Photo|Video)\s+by\s+@?[^\s]+\s+on\s+[A-Za-z]+\s+\d{1,2},\s+\d{4}\.?\s*/i, '')
      .trim();

    const rawCaption = (post.caption || '').trim() || cleanAlt;
    if (!rawCaption) {
      return {
        categoryName: 'Instagram Gönderileri',
        title: post.code ? `Instagram Gönderisi (${post.code})` : `Instagram Gönderisi #${index + 1}`,
        description: cleanAlt || '',
        price: 0,
        tags: [],
      };
    }

    // Extract hashtags
    const tags = Array.from(
      new Set(
        (rawCaption.match(/#[\p{L}\p{N}_]+/gu) || []).map((t) => t.replace(/^#/, ''))
      )
    ).slice(0, 15);

    // Extract price if mentioned in caption (e.g. "450 TL", "450₺", "Fiyat: 350 TL")
    let price = 0;
    const priceMatch = rawCaption.match(
      /(?:fiyat[ıi]?\s*[:\-]?\s*)?(\d{1,3}(?:[.,]\d{3})*(?:[.,]\d{1,2})?)\s*(?:TL|₺|TRY)\b/i
    );
    if (priceMatch) {
      const rawNum = priceMatch[1].replace(/\./g, '').replace(',', '.');
      const parsed = parseFloat(rawNum);
      if (Number.isFinite(parsed) && parsed > 0 && parsed < 1_000_000) {
        price = parsed;
      }
    }

    const lines = rawCaption
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    const firstLine = lines[0] || '';
    const secondLine = lines[1] || '';
    let titleLine = firstLine;
    let descLines = lines.slice(1);
    let categoryName = 'Instagram Koleksiyonu';

    // Handle status prefixes on line 1 like "SATILDI...."
    if (/^(sat[ıi]ld[ıi]|t[üu]kendi|yeni\s*sezon|duyuru)[\s.!…]*$/i.test(firstLine) && secondLine) {
      const statusLabel = firstLine.replace(/[.…!]+$/g, '').trim();
      titleLine = `${secondLine} (${statusLabel})`;
      descLines = lines.slice(2);
    } else if (firstLine.includes('|')) {
      const parts = firstLine
        .split('|')
        .map((p) => p.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '').trim())
        .filter(Boolean);
      if (parts.length >= 2) {
        if (
          /koleksiyonu|sezon/i.test(parts[1]) &&
          secondLine &&
          secondLine.length <= 75 &&
          !/[.!?]$/.test(secondLine)
        ) {
          categoryName = parts[1];
          titleLine = secondLine;
          descLines = lines.slice(2);
        } else {
          categoryName = parts[0];
          titleLine = parts.slice(1).join(' - ');
        }
      }
    } else if (
      /koleksiyonu/i.test(firstLine) &&
      secondLine &&
      secondLine.length <= 75 &&
      !/[.!?]$/.test(secondLine)
    ) {
      categoryName = firstLine.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '').trim() || categoryName;
      titleLine = secondLine;
      descLines = lines.slice(2);
    }

    // Strip leading decorative emojis/symbols from title while keeping letters/numbers
    let cleanTitle = titleLine.replace(/^[^\p{L}\p{N}#]+/gu, '').trim() || titleLine;
    if (cleanTitle.length > 90) {
      // If first line is a full paragraph, take the first sentence or first 75 chars as title
      const firstSentence = cleanTitle.split(/[.!?…]/)[0]?.trim();
      if (firstSentence && firstSentence.length >= 6 && firstSentence.length <= 85) {
        cleanTitle = firstSentence;
      } else {
        cleanTitle = `${cleanTitle.slice(0, 82).trim()}...`;
      }
      descLines = lines;
    }

    const bodyDescription = descLines.length ? descLines.join('\n\n') : rawCaption;

    return {
      categoryName,
      title: cleanTitle,
      description: bodyDescription,
      price,
      tags,
    };
  }

  /**
   * Converts extracted Instagram posts into PlaceFind's structured IMenuCategory[] format
   * so that Instagram profiles and posts can be scraped, converted to WebP, and exported directly.
   */
  public static postsToCategories(posts: IInstagramPost[]): IMenuCategory[] {
    if (!posts.length) return [];

    const byCategory = new Map<string, IMenuItem[]>();
    const titleCounts = new Map<string, number>();

    posts.forEach((post, idx) => {
      const parsed = this.parsePostContent(post, idx);
      let finalTitle = parsed.title;
      const normTitle = finalTitle.toLowerCase().trim();
      const prevCount = titleCounts.get(normTitle) || 0;
      titleCounts.set(normTitle, prevCount + 1);
      if (prevCount > 0) {
        finalTitle =
          post.mediaType === 'carousel_item'
            ? `${finalTitle} (Görsel ${prevCount + 1})`
            : `${finalTitle} #${prevCount + 1}`;
      }

      const itemIdSeed = post.code || `${finalTitle}_${idx}`;
      const hash = crypto.createHash('md5').update(itemIdSeed).digest('hex').slice(0, 8);

      const item: IMenuItem = {
        item_id: `item_${hash}`,
        name: finalTitle,
        description: parsed.description || undefined,
        price: parsed.price,
        currency: 'TRY',
        original_image_url: post.imageUrl,
        is_available: !/\((?:sat[ıi]ld[ıi]|t[üu]kendi)\)/i.test(finalTitle),
        ...(parsed.tags.length ? { tags: parsed.tags } : {}),
      };

      const list = byCategory.get(parsed.categoryName) || [];
      list.push(item);
      byCategory.set(parsed.categoryName, list);
    });

    const categories: IMenuCategory[] = [];
    for (const [catName, items] of byCategory.entries()) {
      const catSlug = this.normalizeText(catName).replace(/\s+/g, '_') || 'instagram';
      categories.push({
        category_id: `cat_${catSlug.slice(0, 32)}`,
        name: catName,
        items,
      });
    }

    return categories;
  }

  /**
   * Extracts structured categories & items (with images and full descriptions) directly from Instagram HTML.
   */
  public static extractMenuFromHtml(html: string, pageUrl?: string): IMenuCategory[] {
    const posts = this.extractPostsFromHtml(html, pageUrl);
    return this.postsToCategories(posts);
  }

  /**
   * Matches Instagram media posts with menu items and converts matched images to WebP.
   * Also enriches missing item descriptions from the matched Instagram caption.
   */
  public static async matchAndEnrichMenu(
    categories: IMenuCategory[],
    instagramUrl: string
  ): Promise<IInstagramMatchResult> {
    const posts = await this.fetchInstagramPosts(instagramUrl);
    if (!posts.length || !categories.length) {
      return { matched_items: 0, images_converted: 0, bytes_saved: 0 };
    }

    let matchedItemsCount = 0;
    const conversions: Array<{ url: string; prefix: string }> = [];
    const targetItems: IMenuItem[] = [];

    for (const category of categories) {
      for (const item of category.items) {
        // Skip items that already have an image
        if (item.original_image_url || item.webp_image_url) continue;

        const normalizedItemName = this.normalizeText(item.name);
        if (normalizedItemName.length < 3) continue;

        // Skip purely generic portion words like "kg", "porsyon", "tek", "duble"
        const cleanItemName = normalizedItemName.replace(/\b(kg|porsyon|servis|tek|duble|yarim|yrm|cl)\b/g, '').trim();
        if (cleanItemName.length < 3) continue;

        const itemWords = cleanItemName.split(' ').filter((w) => w.length > 2);
        if (!itemWords.length) continue;

        // Search posts for matching caption/alt text
        for (let idx = 0; idx < posts.length; idx++) {
          const post = posts[idx];
          const normalizedPostText = this.normalizeText(post.text);
          if (!normalizedPostText) continue;

          // Check direct substring match or high keyword overlap
          const exactMatch = normalizedPostText.includes(normalizedItemName);
          const wordMatches = itemWords.filter((w) => normalizedPostText.includes(w));
          const matchRatio = wordMatches.length / itemWords.length;

          if (
            exactMatch ||
            (itemWords.length >= 2 && matchRatio >= 0.75) ||
            (itemWords.length === 1 && wordMatches.length === 1 && normalizedPostText.includes(itemWords[0]))
          ) {
            console.log(`[InstagramMatcher] Matched item '${item.name}' with Instagram post: "${post.text.slice(0, 60)}..."`);
            item.original_image_url = post.imageUrl;
            if (!item.description && post.caption) {
              const parsed = this.parsePostContent(post, idx);
              if (parsed.description) {
                item.description = parsed.description;
              }
            }
            matchedItemsCount++;
            conversions.push({ url: post.imageUrl, prefix: item.item_id });
            targetItems.push(item);
            break; // Stop after first matched post for this item
          }
        }
      }
    }

    // Convert all newly assigned Instagram images to WebP via ImageService
    let imagesConverted = 0;
    let bytesSaved = 0;

    if (conversions.length) {
      console.log(`[InstagramMatcher] Converting ${conversions.length} Instagram images to WebP...`);
      const results = await ImageService.convertMany(conversions);
      results.forEach((res, idx) => {
        targetItems[idx].webp_image_url = res.url;
        if (res.converted) {
          imagesConverted++;
          if (res.original_bytes && res.webp_bytes) {
            bytesSaved += res.original_bytes - res.webp_bytes;
          }
        }
      });
    }

    return {
      matched_items: matchedItemsCount,
      images_converted: imagesConverted,
      bytes_saved: bytesSaved,
    };
  }
}
