// ─────────────────────────────────────────────────────────────────────────────
//  Proxy wiring — one PROXY_URL, both transports.
//
//  Playwright takes a proxy as a launch option, but Node's global `fetch`
//  ignores proxy environment variables entirely: it needs an explicit undici
//  Dispatcher passed per request. So before this module, PROXY_URL reached
//  ONLY the browser portals (Naukri/Foundit/Indeed/Glassdoor) and silently did
//  nothing for every HTTP path — including LinkedIn, which is ~98% of the
//  pool and the one portal most in need of a different exit IP.
//
//  ── Why an allowlist rather than a global dispatcher ──
//  setGlobalDispatcher() would be one line, but residential proxies bill per
//  GB and a global dispatcher would push Supabase writes, Google Sheets syncs
//  and the ATS/Workday/Oracle JSON pulls through the meter too — all of which
//  already work fine direct from GitHub Actions. Those are the bulk of the
//  pipeline's bytes and none of them are blocked, so paying to relay them is
//  pure waste (and adds a failure mode to portals that currently work).
//
//  Instead only hosts that are actually IP-blocked are proxied, by hostname
//  suffix. Everything else goes direct, unchanged.
// ─────────────────────────────────────────────────────────────────────────────

import * as http from 'node:http';
import { ProxyAgent } from 'undici';
import { Logger, envList } from '../util';

/**
 * Hosts known to block datacenter IPs — confirmed per portal, not guessed:
 *  • linkedin.com  — guest API rate-limits Actions hard (429); the job PAGE is
 *    blocked outright, which is what broke status checks for the whole pool.
 *  • naukri / foundit / monsterindia — Akamai, 403 to datacenter ranges.
 *  • indeed        — Cloudflare.
 *  • glassdoor     — bot-walled.
 * Deliberately NOT here: greenhouse/lever/ashby/myworkdayjobs/oraclecloud —
 * all reliably reachable direct, so they must not consume proxy bandwidth.
 * Override with PROXY_HOSTS (comma-separated hostname suffixes).
 */
const DEFAULT_PROXY_HOSTS = [
  'linkedin.com',
  'naukri.com',
  'foundit.in',
  'monsterindia.com',
  'indeed.com',
  'glassdoor.com',
  'glassdoor.co.in',
];

/** `undefined` = not yet resolved, `null` = resolved to "no proxy configured". */
let cachedAgent: ProxyAgent | null | undefined;
let warnedInvalid = false;

function parsed(): URL | null {
  const raw = process.env.PROXY_URL?.trim();
  if (!raw) return null;
  try {
    return new URL(raw);
  } catch {
    if (!warnedInvalid) {
      warnedInvalid = true;
      // eslint-disable-next-line no-console
      console.warn('[proxy] PROXY_URL is not a valid URL — continuing WITHOUT a proxy. ' +
        'Expected form: http://user:pass@host:port');
    }
    return null;
  }
}

/**
 * Credentials are passed explicitly rather than left inline in the URI:
 * Oxylabs-style usernames carry session/country parameters separated by `-`
 * and passwords routinely contain characters that must be percent-encoded in
 * a URL, so they are decoded here before being Base64'd into the auth header.
 */
function buildAgent(u: URL): ProxyAgent {
  const token = u.username
    ? `Basic ${Buffer.from(
      `${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`,
    ).toString('base64')}`
    : undefined;
  return new ProxyAgent({ uri: `${u.protocol}//${u.host}`, token });
}

/** The shared ProxyAgent, or undefined when PROXY_URL is unset/invalid. */
function agent(): ProxyAgent | undefined {
  if (cachedAgent === undefined) {
    const u = parsed();
    cachedAgent = u ? buildAgent(u) : null;
  }
  return cachedAgent ?? undefined;
}

/** True when a proxy is configured at all (regardless of host). */
export function proxyConfigured(): boolean {
  return agent() !== undefined;
}

/** Host-suffix match, so "www.linkedin.com" and "in.linkedin.com" both hit. */
export function shouldProxy(url: string): boolean {
  if (!proxyUsable()) return false;   // a proxy that failed preflight: go direct rather than fail
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return false;
  }
  return envList('PROXY_HOSTS', DEFAULT_PROXY_HOSTS)
    .some((h) => host === h || host.endsWith(`.${h}`));
}

/**
 * Spread into a fetch() init to route that single request through the proxy
 * when its host needs one:  `fetch(url, { ...proxyInit(url), headers })`.
 *
 * `dispatcher` is an undici extension to RequestInit that Node implements but
 * does not yet declare in its fetch types, hence the cast.
 */
export function proxyInit(url: string): RequestInit {
  if (!shouldProxy(url)) return {};
  return { dispatcher: agent() } as unknown as RequestInit;
}

/**
 * Force a request through the proxy regardless of PROXY_HOSTS. Only for
 * preflight checks that must measure the proxy itself — a diagnostic cannot
 * use proxyInit(), because the host it probes is unlikely to be on the
 * allowlist and it would then silently measure the DIRECT path and report a
 * working proxy as broken. Not for scraping: that must honour the allowlist,
 * which is what keeps unblocked hosts off the metered connection.
 */
export function forcedProxyInit(): RequestInit {
  const a = agent();
  return a ? ({ dispatcher: a } as unknown as RequestInit) : {};
}

/** Playwright's launch-option shape for the same PROXY_URL. */
export function playwrightProxy(): { server: string; username?: string; password?: string } | undefined {
  const u = parsed();
  if (!u) return undefined;
  return {
    server: `${u.protocol}//${u.host}`,
    username: u.username ? decodeURIComponent(u.username) : undefined,
    password: u.password ? decodeURIComponent(u.password) : undefined,
  };
}

// ── Preflight ────────────────────────────────────────────────────────────────
// Why this exists: on Dec 3-4 the proxy answered every request with
// "407 Proxy Authentication Required" (account out of balance / expired), and
// nothing said so. Naukri, Indeed and Foundit each burned their full budget
// (~85 minutes) on ERR_HTTP_RESPONSE_CODE_FAILURE, WorkIndia's fallback threw
// "fetch failed", and the run stats just showed 0 jobs. One request up front
// turns that into a single clear error and lets the run skip those portals.

let proxyDownReason: string | null = null;

/** Configured AND passed preflight (or preflight not run yet). */
export function proxyUsable(): boolean {
  return proxyConfigured() && proxyDownReason === null;
}

/** Why the proxy was found unusable this run, or null. */
export function proxyDownWhy(): string | null {
  return proxyDownReason;
}

function describeFetchError(err: unknown): string {
  const e = err as Error & { cause?: { message?: string; code?: string } };
  return e.cause?.message ?? e.cause?.code ?? e.message;
}

/**
 * The proxy's own answer to a CONNECT, as a status code. undici reports a
 * refused tunnel only as "Request was cancelled", which hides the one fact
 * that matters (407 = login refused, 402 = out of balance, …), so when the
 * preflight fails we ask the proxy directly.
 */
function connectStatus(u: URL): Promise<string> {
  return new Promise((resolve) => {
    const headers: Record<string, string> = { Host: 'api.ipify.org:443' };
    if (u.username) {
      headers['Proxy-Authorization'] = `Basic ${Buffer.from(
        `${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString('base64')}`;
    }
    const req = http.request({
      host: u.hostname, port: Number(u.port) || 80, method: 'CONNECT', path: 'api.ipify.org:443', headers,
      timeout: 15_000,
    });
    req.on('connect', (res, socket) => {
      socket.destroy();
      resolve(`proxy answered HTTP ${res.statusCode}${res.statusMessage ? ` ${res.statusMessage}` : ''}`);
    });
    req.on('timeout', () => { req.destroy(); resolve('proxy did not answer within 15s'); });
    req.on('error', (err) => resolve(`could not reach the proxy (${err.message})`));
    req.end();
  });
}

/**
 * One request through the proxy to a neutral IP-echo host (two attempts, so a
 * single flaky connection doesn't disable the proxy for the night). Returns
 * true when the proxy works; otherwise records why, logs it, and returns false.
 */
export async function preflightProxy(log: Logger): Promise<boolean> {
  const a = agent();
  if (!a) return false;
  let reason = '';
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await fetch('https://api.ipify.org?format=json', {
        dispatcher: a, signal: AbortSignal.timeout(20_000),
      } as unknown as RequestInit);
      if (res.ok) {
        const { ip } = await res.json() as { ip?: string };
        proxyDownReason = null;
        log.info(`proxy preflight ok (exit IP ${ip ?? 'unknown'})`);
        return true;
      }
      reason = `HTTP ${res.status}`;
    } catch (err) {
      reason = describeFetchError(err);
    }
  }
  const u = parsed();
  if (u && u.protocol === 'http:') reason = `${await connectStatus(u)} (fetch said: ${reason})`;
  proxyDownReason = reason;
  log.error(`proxy preflight FAILED: ${reason}. ` +
    (/407/.test(reason)
      ? 'The proxy refused our login (407) — usually the traffic balance or subscription has run out, ' +
        'or the credentials in PROXY_URL were changed. '
      : '') +
    'Portals that need the proxy are skipped this run.');
  return false;
}

/** One-line startup summary so runs state plainly whether a proxy is in play. */
export function logProxyStatus(log: Logger): void {
  const u = parsed();
  if (!u) {
    log.info('proxy: none configured (PROXY_URL unset) — all requests go direct');
    return;
  }
  log.info(`proxy: ${u.protocol}//${u.host} active for [${envList('PROXY_HOSTS', DEFAULT_PROXY_HOSTS).join(', ')}]`);
}

/**
 * Close the shared agent's sockets. MUST be called before a script finishes.
 *
 * ProxyAgent holds keep-alive connections open, which are active libuv
 * handles: Node will not exit while they exist, so a pipeline step that has
 * done all its work just sits there until the GitHub Actions job hits its
 * timeout. Confirmed locally — the process was still alive 3s after main()
 * resolved, and only exited on an explicit process.exit(). Direct `fetch`
 * does not have this problem, which is why it only appears once a proxy is
 * configured (i.e. it would have shown up in production, not in testing).
 */
export async function closeProxy(): Promise<void> {
  const a = cachedAgent;
  cachedAgent = undefined;
  if (a) await a.close().catch(() => {});
}

/** Test seam — forget the cached agent so a changed PROXY_URL is picked up. */
export function resetProxyForTesting(): void {
  cachedAgent = undefined;
  warnedInvalid = false;
}
