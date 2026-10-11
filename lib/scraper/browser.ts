// ─────────────────────────────────────────────────────────────────────────────
//  Playwright browser engine for portals behind a JS / anti-bot challenge
//  (Naukri reCAPTCHA, Indeed Cloudflare, Foundit, Glassdoor, …).
//
//  One shared headless Chromium for the whole run (a 2GB VPS can't afford one
//  browser per portal). Adapters open a fresh context per portal so cookies
//  don't leak between sites. Light stealth: real UA, viewport, locale, and
//  a navigator.webdriver mask — enough to pass most challenges without a
//  paid stealth plugin. Not guaranteed: aggressive portals will still block
//  intermittently, which is inherent to direct scraping.
// ─────────────────────────────────────────────────────────────────────────────

import { Browser, BrowserContext, chromium, Page } from 'playwright';
import { Logger } from '../util';
import { randomUserAgent } from './http';
import { playwrightProxy } from './proxy';

let browser: Browser | null = null;

const LAUNCH_ARGS = [
  '--no-sandbox',
  '--disable-blink-features=AutomationControlled',
  '--disable-dev-shm-usage', // avoids /dev/shm exhaustion on small VPS
];

/**
 * Real Chrome, not Playwright's bundled Chromium.
 *
 * Akamai fingerprints the bundled build itself — not the IP, and not
 * navigator.webdriver. Confirmed by running the same page, same proxy, same
 * India exit IP, same UA and stealth init script through both:
 *   bundled chromium -> "Access Denied" (Akamai edgesuite error page)
 *   real Chrome      -> "Data Scientist Jobs - 19505 Data Scientist..."
 * A plain HTTP fetch over the same proxy returns 200, which is what ruled the
 * IP out as the cause.
 *
 * Needs Chrome present: `npx playwright install chrome` (CI) or a local
 * install. If the channel is unavailable we fall back to bundled Chromium
 * rather than failing the whole run — the HTTP portals are unaffected, and
 * the Akamai-guarded ones (Naukri/Foundit) would simply yield nothing, which
 * is what they already did before this.
 */
export async function getBrowser(log: Logger): Promise<Browser> {
  if (browser && browser.isConnected()) return browser;
  // Parsed in lib/scraper/proxy.ts so the browser and HTTP transports can
  // never drift apart on how PROXY_URL is read (notably credential decoding).
  const proxy = playwrightProxy();
  const channel = process.env.PLAYWRIGHT_CHANNEL ?? 'chrome';

  try {
    browser = await chromium.launch({ headless: true, channel, proxy, args: LAUNCH_ARGS });
    log.info(`launched headless ${channel}${proxy ? ` via proxy ${proxy.server}` : ' (no proxy)'}`);
    return browser;
  } catch (err) {
    log.warn(`could not launch channel "${channel}" (${(err as Error).message.split('\n')[0]}) — ` +
      'falling back to bundled Chromium. Akamai-protected portals (Naukri/Foundit) will likely ' +
      'be refused; install real Chrome with `npx playwright install chrome` to fix.');
  }

  browser = await chromium.launch({ headless: true, proxy, args: LAUNCH_ARGS });
  log.info(`launched bundled Chromium${proxy ? ` via proxy ${proxy.server}` : ' (no proxy)'}`);
  return browser;
}

export async function closeBrowser(): Promise<void> {
  if (browser) {
    await browser.close().catch(() => {});
    browser = null;
  }
}

/** Fresh isolated context with human-ish fingerprint. */
export async function newContext(log: Logger): Promise<BrowserContext> {
  const b = await getBrowser(log);
  const context = await b.newContext({
    userAgent: randomUserAgent(),
    viewport: { width: 1366, height: 768 },
    locale: 'en-IN',
    timezoneId: 'Asia/Kolkata',
    javaScriptEnabled: true,
    serviceWorkers: 'block',
  });

  // Hide the two most-checked automation tells
  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    // @ts-expect-error test hook
    window.chrome = { runtime: {} };
  });

  // Block images/fonts/media — big speed + memory win, data is unaffected
  await context.route('**/*', (route) => {
    const type = route.request().resourceType();
    if (type === 'image' || type === 'font' || type === 'media') return route.abort();
    return route.continue();
  });

  return context;
}

/**
 * Run `fn` against a fresh page in its own context, always cleaning up.
 * Adapters get a ready-to-use Page and never touch context lifecycle.
 */
export async function withPage<T>(log: Logger, fn: (page: Page) => Promise<T>): Promise<T> {
  const context = await newContext(log);
  const page = await context.newPage();
  page.setDefaultTimeout(45_000);
  try {
    return await fn(page);
  } finally {
    await context.close().catch(() => {});
  }
}
