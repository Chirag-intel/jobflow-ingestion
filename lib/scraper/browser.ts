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
  for (const ctx of sharedContexts.values()) await (await ctx).close().catch(() => {});
  sharedContexts.clear();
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

  // Block images, fonts, media and ad/analytics scripts. Done with Chrome's
  // own URL blocking, NOT context.route(): any route() handler disables the
  // browser's HTTP cache, so every search re-downloaded each site's JS
  // bundles, ~3MB a page on Indeed and Foundit, all of it metered proxy
  // traffic. With the cache working, a reused context fetches them once.
  context.on('page', (page) => { void blockUrls(page); });

  return context;
}

const BLOCKED_URLS = [
  '*.png', '*.jpg', '*.jpeg', '*.gif', '*.webp', '*.avif', '*.svg', '*.ico',
  '*.woff', '*.woff2', '*.ttf', '*.otf', '*.eot', '*.mp4', '*.webm', '*.mp3',
  '*google-analytics.com*', '*googletagmanager.com*', '*doubleclick.net*',
  '*googlesyndication.com*', '*googleadservices.com*', '*facebook.net*', '*facebook.com/tr*',
  '*hotjar.com*', '*clarity.ms*', '*criteo.*', '*taboola.com*', '*outbrain.com*',
  '*moengage.com*', '*webengage.com*', '*branch.io*', '*segment.io*', '*segment.com*',
  '*newrelic.com*', '*nr-data.net*', '*sentry.io*', '*bing.com/bat*', '*linkedin.com/px*',
  '*licdn.com/li.lms*', '*quantserve.com*', '*scorecardresearch.com*', '*adnxs.com*',
];

let transferred = 0;
/** Bytes the browser has pulled over the network (cache hits count ~0). */
export const transferredBytes = (): number => transferred;

async function blockUrls(page: Page): Promise<void> {
  if ((page as unknown as { __blocked?: boolean }).__blocked) return;
  (page as unknown as { __blocked?: boolean }).__blocked = true;
  try {
    const cdp = await page.context().newCDPSession(page);
    cdp.on('Network.loadingFinished', (e: { encodedDataLength?: number }) => { transferred += e.encodedDataLength ?? 0; });
    await cdp.send('Network.enable');
    await cdp.send('Network.setBlockedURLs', { urls: BLOCKED_URLS });
  } catch { /* page closed before setup; nothing to block */ }
}

/**
 * Run `fn` against a fresh page in its own context, always cleaning up.
 * Adapters get a ready-to-use Page and never touch context lifecycle.
 */
/** Contexts shared across one portal's searches, so the HTTP cache carries over. */
const sharedContexts = new Map<string, Promise<BrowserContext>>();

/**
 * Run `fn` against a fresh page, always cleaning it up. With `contextKey`
 * (the portal key), every call for that portal reuses one browser context,
 * so cookies and cached scripts persist across its searches; without it, the
 * page gets its own throwaway context.
 */
export async function withPage<T>(log: Logger, fn: (page: Page) => Promise<T>, contextKey?: string): Promise<T> {
  let context: BrowserContext;
  if (contextKey) {
    if (!sharedContexts.has(contextKey)) sharedContexts.set(contextKey, newContext(log));
    context = await sharedContexts.get(contextKey)!;
  } else {
    context = await newContext(log);
  }
  const page = await context.newPage();
  await blockUrls(page);   // the 'page' listener is async; make sure it is set before navigating
  page.setDefaultTimeout(45_000);
  try {
    return await fn(page);
  } finally {
    if (contextKey) await page.close().catch(() => {});
    else await context.close().catch(() => {});
  }
}
