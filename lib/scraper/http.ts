// ─────────────────────────────────────────────────────────────────────────────
//  Lightweight HTTP fetcher for portals that serve data without a JS challenge
//  (currently LinkedIn's guest jobs API). Rotating UA, jittered, retried.
// ─────────────────────────────────────────────────────────────────────────────

import { Logger, retry } from '../util';
import { forcedProxyInit, proxyConfigured, proxyInit } from './proxy';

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
const DEFAULT_BODY_LIMIT = 3_000_000; // 3MB cap for HTML pages
// ATS JSON boards can be large (OpenAI's Ashby board is ~11MB) — allow more so
// the JSON isn't truncated into an unparseable string.
const MAX_BODY_LIMIT = 50_000_000;

/** GET with rotating UA + retry. Throws on network error; returns non-2xx as-is. */
export async function httpGet(
  url: string,
  opts: { headers?: Record<string, string>; timeoutMs?: number; log?: Logger; label?: string; maxBytes?: number } = {},
): Promise<HttpResult> {
  const { headers = {}, timeoutMs = DEFAULT_TIMEOUT, log, label = 'httpGet' } = opts;
  const bodyLimit = Math.min(opts.maxBytes ?? DEFAULT_BODY_LIMIT, MAX_BODY_LIMIT);

  return retry(async () => {
    const res = await fetch(url, {
      ...proxyInit(url),   // no-op unless PROXY_URL is set AND this host needs it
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
    return { status: res.status, body: raw.slice(0, bodyLimit), finalUrl: res.url };
  }, { attempts: 3, baseMs: 3000, label, log });
}

/**
 * GET without the proxy, falling back to it only if the site refuses us.
 * For portals that serve plain HTML/JSON (Shine, WorkIndia, IIMJobs): direct
 * requests cost nothing, while every proxied byte is billed. If GitHub's IPs
 * are blocked (403/429/503 or a network error), the same request is retried
 * once through PROXY_URL so the portal still works, just not for free.
 */
export async function getPreferDirect(
  url: string,
  opts: { headers?: Record<string, string>; timeoutMs?: number; log?: Logger; label?: string } = {},
): Promise<HttpResult & { viaProxy: boolean }> {
  const { headers = {}, timeoutMs = DEFAULT_TIMEOUT, log, label = 'getPreferDirect' } = opts;
  const init = (extra: RequestInit): RequestInit => ({
    ...extra,
    headers: {
      'User-Agent': randomUserAgent(),
      'Accept': 'text/html,application/xhtml+xml,application/json,*/*;q=0.8',
      'Accept-Language': 'en-IN,en;q=0.9',
      ...headers,
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs),
  });
  let res: Response | null = null;
  try {
    res = await fetch(url, init({}));
  } catch (err) {
    log?.warn(`${label}: direct request failed (${(err as Error).message})`);
  }
  if ((!res || [403, 429, 503].includes(res.status)) && proxyConfigured()) {
    res?.body?.cancel().catch(() => {});
    log?.warn(`${label}: direct ${res ? `HTTP ${res.status}` : 'failed'}, retrying through the proxy`);
    const proxied = await fetch(url, init(forcedProxyInit()));
    const body = (await proxied.text()).slice(0, DEFAULT_BODY_LIMIT);
    return { status: proxied.status, body, finalUrl: proxied.url, viaProxy: true };
  }
  if (!res) throw new Error(`${label}: request failed and no proxy configured`);
  const body = (await res.text()).slice(0, DEFAULT_BODY_LIMIT);
  return { status: res.status, body, finalUrl: res.url, viaProxy: false };
}
