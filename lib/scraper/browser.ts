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

let browser: Browser | null = null;

/**
 * Optional proxy, from PROXY_URL (e.g. http://user:pass@host:port).
 * Portals with datacenter-IP blocking (Naukri/Akamai, sometimes Indeed) only
 * clear reliably through a residential proxy — without one they return 403.
 */
function proxyConfig(): { server: string; username?: string; password?: string } | undefined {
  const raw = process.env.PROXY_URL;
  if (!raw) return undefined;
  try {
    const u = new URL(raw);
    return {
      server: `${u.protocol}//${u.host}`,
      username: u.username || undefined,
      password: u.password || undefined,
    };
  } catch {
    return undefined;
  }
}

export async function getBrowser(log: Logger): Promise<Browser> {
  if (browser && browser.isConnected()) return browser;
  const proxy = proxyConfig();
  log.info(`launching headless Chromium${proxy ? ` via proxy ${proxy.server}` : ' (no proxy)'}`);
  browser = await chromium.launch({
    headless: true,
    proxy,
    args: [
      '--no-sandbox',
      '--disable-blink-features=AutomationControlled',
      '--disable-dev-shm-usage', // avoids /dev/shm exhaustion on small VPS
    ],
  });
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
