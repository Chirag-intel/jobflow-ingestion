// ─────────────────────────────────────────────────────────────────────────────
//  Lightweight HTTP fetcher for portals that serve data without a JS challenge
//  (currently LinkedIn's guest jobs API). Rotating UA, jittered, retried.
// ─────────────────────────────────────────────────────────────────────────────

import { Logger, retry } from '../util';

const USER_AGENTS = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15',
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
];

export function randomUserAgent(): string {
  return USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)];
}

export interface HttpResult {
  status: number;
  body: string;
  finalUrl: string;
}

const DEFAULT_TIMEOUT = 20_000;
const BODY_LIMIT = 3_000_000; // 3MB cap

/** GET with rotating UA + retry. Throws on network error; returns non-2xx as-is. */
export async function httpGet(
  url: string,
  opts: { headers?: Record<string, string>; timeoutMs?: number; log?: Logger; label?: string } = {},
): Promise<HttpResult> {
  const { headers = {}, timeoutMs = DEFAULT_TIMEOUT, log, label = 'httpGet' } = opts;

  return retry(async () => {
    const res = await fetch(url, {
      headers: {
        'User-Agent': randomUserAgent(),
        'Accept': 'text/html,application/xhtml+xml,application/json,*/*;q=0.8',
        'Accept-Language': 'en-IN,en;q=0.9',
        ...headers,
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
    });

    // Anti-bot statuses are worth a retry (different UA / after backoff)
    if ([429, 503].includes(res.status)) {
      throw new Error(`${label}: got ${res.status} (rate-limited/blocked)`);
    }

    const raw = await res.text();
    return { status: res.status, body: raw.slice(0, BODY_LIMIT), finalUrl: res.url };
  }, { attempts: 3, baseMs: 3000, label, log });
}
