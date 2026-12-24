import axios from 'axios';
import { config } from '../config';
import { launchBrowser } from './browser';
import { assertPublicUrl, guardedRequest, isPublicUrlCached } from './netGuard';

export interface IRenderResult {
  html: string;
  /** Final URL after redirects. */
  url: string;
  /** 'playwright' when JS was executed, 'static_html' for a plain fetch. */
  method: 'playwright' | 'static_html';
  status?: number;
}

const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

/**
 * Fetches page HTML for the scraper workers (spec §2 - Playwright workers).
 *
 * Most QR menu platforms (FineDine, Menulux, Adisyo...) render their menu
 * client-side, so a plain HTTP fetch returns an empty shell. When a Chromium
 * build is reachable we render with Playwright; otherwise we degrade to a
 * static fetch rather than failing the job.
 */
export class RenderService {
  private static browserPromise: Promise<any> | null = null;
  private static retryBrowserAt = 0;
  private static renderCache = new Map<string, { result: IRenderResult; ts: number }>();
  private static readonly RENDER_CACHE_TTL_MS = 45_000;

  /**
   * Hosts whose last Playwright render threw, and when we learned it.
   *
   * A crawl fetches every page of one menu from one host, so without this the
   * whole crawl pays the same navigation timeout page after page before
   * falling back. The verdict expires because a stall is usually the site
   * having a bad minute, not a permanent property of the host.
   */
  private static staticOnlyHosts = new Map<string, number>();
  private static readonly STATIC_ONLY_TTL_MS = 10 * 60_000;

  private static hostOf(url: string): string {
    try {
      return new URL(url).host;
    } catch {
      return '';
    }
  }

  private static isStaticOnly(host: string): boolean {
    const since = this.staticOnlyHosts.get(host);
    if (since === undefined) return false;
    if (Date.now() - since < this.STATIC_ONLY_TTL_MS) return true;
    this.staticOnlyHosts.delete(host);
    return false;
  }

  /**
   * Shared browser, relaunched if it dies. A launch failure is remembered only
   * for a while: one bad moment must not switch JS rendering off for good.
   */
  private static async getBrowser(): Promise<any | null> {
    if (!config.playwrightEnabled || Date.now() < this.retryBrowserAt) return null;

    if (!this.browserPromise) {
      const launching: Promise<any> = launchBrowser()
        .then((browser) => {
          browser.on('disconnected', () => {
            if (this.browserPromise === launching) this.browserPromise = null;
          });
          return browser;
        })
        .catch((error: any) => {
          console.warn(
            `[RenderService] Playwright unavailable (${error.message}). Falling back to static HTML fetch.`
          );
          this.retryBrowserAt = Date.now() + 5 * 60_000;
          this.browserPromise = null;
          return null;
        });
      this.browserPromise = launching;
    }

    return this.browserPromise;
  }

  private static extractYemeksepetiVendorCode(url: string): string | null {
    try {
      const parsed = new URL(url);
      if (!/yemeksepeti\.com/i.test(parsed.hostname)) return null;
      const match = parsed.pathname.match(/\/restaurant\/([a-zA-Z0-9_-]+)/i);
      if (match && match[1]) return match[1];
      const vendorMatch = parsed.pathname.match(/\/vendor\/([a-zA-Z0-9_-]+)/i);
      if (vendorMatch && vendorMatch[1]) return vendorMatch[1];
      return null;
    } catch {
      return null;
    }
  }

  private static async fetchYemeksepetiVendor(vendorCode: string): Promise<any | null> {
    try {
      const response = await axios.get(`https://tr.fd-api.com/api/v5/vendors/${vendorCode}?include=menus`, {
        headers: {
          'User-Agent': 'Yemeksepeti/1.0',
          'X-FP-API-KEY': 'android',
        },
        timeout: 10000,
      });
      return response.data;
    } catch {
      return null;
    }
  }

  /** Keeps a literal "</script>" inside JSON from ending the element early. */
  private static scriptSafe(json: string): string {
    return json.replace(/</g, '\\u003c');
  }

  public static async render(url: string): Promise<IRenderResult> {
    const cached = this.renderCache.get(url);
    if (cached && Date.now() - cached.ts < this.RENDER_CACHE_TTL_MS) {
      return cached.result;
    }

    // Yemeksepeti / Delivery Hero anti-bot bypass: web pages are blocked by PerimeterX & Cloudflare (403 Access Denied).
    // Fetch directly from the mobile API and synthesize a document with the captured API JSON payload.
    const yemeksepetiVendor = this.extractYemeksepetiVendorCode(url);
    if (yemeksepetiVendor) {
      const apiData = await this.fetchYemeksepetiVendor(yemeksepetiVendor);
      if (apiData) {
        const vendorName = apiData.data?.name || 'Yemeksepeti';
        const html = `<!DOCTYPE html><html><head><title>${String(vendorName).replace(/[<>&]/g, ' ')}</title></head><body><script class="pf-captured-api" type="application/json">${this.scriptSafe(JSON.stringify(apiData))}</script></body></html>`;
        const result: IRenderResult = {
          html,
          url,
          method: 'static_html',
          status: 200,
        };
        this.renderCache.set(url, { result, ts: Date.now() });
        return result;
      }
    }

    await assertPublicUrl(url);

    const host = this.hostOf(url);
    const browser = this.isStaticOnly(host) ? null : await this.getBrowser();

    if (browser) {
      let context: any;
      try {
        context = await browser.newContext({
          userAgent: USER_AGENT,
          locale: 'tr-TR',
          viewport: { width: 1366, height: 768 },
          extraHTTPHeaders: {
            'Accept-Language': 'tr-TR,tr;q=0.9,en-US;q=0.8,en;q=0.7',
            'sec-ch-ua': '"Chromium";v="122", "Not(A:Brand";v="24", "Google Chrome";v="122"',
            'sec-ch-ua-mobile': '?0',
            'sec-ch-ua-platform': '"macOS"',
            'sec-fetch-dest': 'document',
            'sec-fetch-mode': 'navigate',
            'sec-fetch-site': 'none',
            'sec-fetch-user': '?1',
            'upgrade-insecure-requests': '1',
          },
        });

        await context.addInitScript(() => {
          try {
            Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
          } catch {}
        });

        await context.route('**/*', async (route: any) => {
          if (await isPublicUrlCached(route.request().url())) await route.continue().catch(() => undefined);
          else await route.abort('blockedbyclient').catch(() => undefined);
        });

        const page = await context.newPage();
        const capturedApiPayloads: string[] = [];

        page.on('response', async (res: any) => {
          try {
            const resUrl = res.url();
            const contentType = (res.headers()['content-type'] || '').toLowerCase();
            if (
              (resUrl.includes('/graphql') ||
                resUrl.includes('/api/') ||
                resUrl.includes('/vendors/') ||
                resUrl.includes('/bento') ||
                resUrl.includes('/menu') ||
                resUrl.includes('/catalog') ||
                resUrl.includes('/products')) &&
              (contentType.includes('json') ||
                contentType.includes('javascript') ||
                resUrl.includes('/graphql'))
            ) {
              let text = await res.text().catch(() => '');
              if (text) {
                text = text.replace(/^for\s*\(;;\);\s*/, '').trim();
              }
              if (text && text.length > 50 && text.length < 5000000 && (text.startsWith('{') || text.startsWith('['))) {
                capturedApiPayloads.push(text);
              }
            }
          } catch {}
        });

        // 'commit' returns as soon as the response lands. Waiting for
        // DOMContentLoaded *inside* goto makes the render hostage to a single
        // stalled subresource: one blocking script that never returns throws
        // the whole navigation away after the full timeout, even though the
        // document itself arrived in milliseconds. The waits below reach the
        // same milestones but best-effort, so a stall costs us the markup JS
        // would have added rather than the page.
        const response = await page.goto(url, {
          waitUntil: 'commit',
          timeout: config.scraperTimeoutMs,
        });
        const domReady = await page
          .waitForLoadState('domcontentloaded', {
            timeout: Math.min(config.scraperTimeoutMs, 10000),
          })
          .then(() => true)
          .catch(() => false);

        // Give client-side menu rendering a chance to settle. Skipped when the
        // document never finished parsing: networkidle is a strictly later
        // milestone, so waiting for it would only spend a second budget on the
        // same stalled request.
        if (domReady) {
          await page
            .waitForLoadState('networkidle', { timeout: Math.min(config.scraperTimeoutMs, 8000) })
            .catch(() => undefined);
        }

        // Playwright sayfa kaydırma ve lazy load / sonsuz kaydırma yükletme
        await page
          .evaluate(async () => {
            document.querySelectorAll('div[role="dialog"], div[class*="login"], div[class*="modal"], [id*="cookie"], [class*="cookie"]').forEach((el) => el.remove());
            if (document.body) document.body.style.overflow = 'auto';

            document.querySelectorAll('img').forEach((img) => {
              img.loading = 'eager';
              const lazySrc = img.getAttribute('data-src') || img.getAttribute('data-original') || img.getAttribute('data-lazy-src') || img.getAttribute('data-image');
              if (lazySrc && (!img.src || img.src.startsWith('data:'))) {
                img.src = lazySrc;
              }
            });

            await new Promise<void>((resolve) => {
              let totalHeight = 0;
              const distance = 800;
              let passes = 0;
              const timer = setInterval(() => {
                window.scrollBy(0, distance);
                totalHeight += distance;
                document.querySelectorAll('div[role="dialog"], div[class*="login"], div[class*="modal"]').forEach((el) => el.remove());
                if (document.body) document.body.style.overflow = 'auto';

                document.querySelectorAll('img').forEach((img) => {
                  const lazySrc = img.getAttribute('data-src') || img.getAttribute('data-original') || img.getAttribute('data-lazy-src') || img.getAttribute('data-image');
                  if (lazySrc && (!img.src || img.src.startsWith('data:'))) {
                    img.src = lazySrc;
                  }
                });

                passes++;
                const maxScroll = Math.max(document.body?.scrollHeight || 0, document.documentElement?.scrollHeight || 0);
                if (passes >= 45 || totalHeight >= (maxScroll || 30000)) {
                  clearInterval(timer);
                  resolve();
                }
              }, 120);
            });
          })
          .catch(() => undefined);
        await page.waitForTimeout(2000).catch(() => undefined); // Resimlerin yüklenmesini bekle

        // Redirects bypass interception, so vet where the page actually ended up.
        await assertPublicUrl(page.url());

        let html = await page.content();
        if (capturedApiPayloads.length > 0) {
          const apiScripts = capturedApiPayloads
            .map((payload) => `<script class="pf-captured-api" type="application/json">${this.scriptSafe(payload)}</script>`)
            .join('\n');
          html += `\n${apiScripts}`;
        }

        const result: IRenderResult = {
          html,
          url: page.url(),
          method: 'playwright',
          status: response?.status(),
        };
        if (this.renderCache.size >= 30) {
          const oldestKey = this.renderCache.keys().next().value;
          if (oldestKey) this.renderCache.delete(oldestKey);
        }
        this.renderCache.set(url, { result, ts: Date.now() });
        return result;
      } catch (error: any) {
        console.warn(`[RenderService] Playwright render failed for ${url}: ${error.message}`);
        // Spare the rest of this crawl the same timeout (see staticOnlyHosts).
        if (host) this.staticOnlyHosts.set(host, Date.now());
      } finally {
        await context?.close().catch(() => undefined);
      }
    }

    const response = await axios.get(url, {
      ...guardedRequest,
      timeout: config.scraperTimeoutMs,
      maxContentLength: 25 * 1024 * 1024,
      headers: {
        'User-Agent': USER_AGENT,
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'tr-TR,tr;q=0.9,en-US;q=0.8,en;q=0.7',
      },
      responseType: 'text',
      transformResponse: [(data) => data],
      validateStatus: (status) => status < 500,
    });

    return {
      html: typeof response.data === 'string' ? response.data : String(response.data),
      // Relative links on the page resolve against the post-redirect address.
      url: response.request?.res?.responseUrl || url,
      method: 'static_html',
      status: response.status,
    };
  }

  public static async close(): Promise<void> {
    const browser = await this.browserPromise?.catch(() => null);
    if (browser) await browser.close().catch(() => undefined);
    this.browserPromise = null;
  }
}
