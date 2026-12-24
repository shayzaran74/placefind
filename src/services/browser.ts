import fs from 'fs';
import { config } from '../config';

const USER_AGENTS = [
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36',
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Safari/605.1.15',
];

/** Rotates the User-Agent so repeated scrapes do not share one fingerprint. */
export function randomUserAgent(): string {
  return USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)];
}

/** Random think-time between navigations (anti-ban pacing). */
export function randomDelayMs(): number {
  const min = Math.min(config.scraperMinDelayMs, config.scraperMaxDelayMs);
  const max = Math.max(config.scraperMinDelayMs, config.scraperMaxDelayMs);
  return min + Math.floor(Math.random() * (max - min + 1));
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Configured Chromium if it exists, else a distro one, else Playwright's own. */
function resolveExecutablePath(): string | undefined {
  return [
    config.playwrightExecutablePath,
    '/usr/bin/chromium-browser',
    '/usr/bin/chromium',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/google-chrome',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].find((candidate) => candidate && fs.existsSync(candidate));
}

/**
 * Keeps the browser off the internal network even across redirects, which
 * Playwright's request interception does not see.
 */
const PRIVATE_HOST_RULES = [
  'localhost', '*.localhost', '*.internal', '*.local', '0.0.0.0', '127.*', '10.*', '192.168.*', '169.254.*',
  ...Array.from({ length: 16 }, (_, i) => `172.${16 + i}.*`),
  'mongo', 'redis', 'app',
]
  .map((host) => `MAP ${host} ~NOTFOUND`)
  .join(', ');

/**
 * Launches (or connects to) Chromium. Shared by RenderService and the Maps
 * scraper so browser configuration lives in exactly one place.
 */
export async function launchBrowser(): Promise<any> {
  const { chromium } = await import('playwright-core');

  if (config.playwrightWsEndpoint) {
    return chromium.connect(config.playwrightWsEndpoint, { timeout: 15000 });
  }

  const executablePath = resolveExecutablePath();
  return chromium.launch({
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--disable-blink-features=AutomationControlled',
      // Newer Chromium refuses http-only sites (ERR_BLOCKED_BY_CLIENT), which
      // many small venues still run. This list replaces Playwright's own, so
      // it repeats the entries of it that matter here.
      '--disable-features=HttpsUpgrades,HttpsFirstBalancedMode,HttpsFirstBalancedModeAutoEnable,HttpsFirstModeV2,' +
        'Translate,MediaRouter,DialMediaRouteProvider,OptimizationHints,PaintHolding,ThirdPartyStoragePartitioning',
      ...(config.allowPrivateHosts ? [] : [`--host-resolver-rules=${PRIVATE_HOST_RULES}`]),
    ],
    ...(executablePath ? { executablePath } : {}),
    ...(config.scraperProxyUrl ? { proxy: { server: config.scraperProxyUrl } } : {}),
  });
}
