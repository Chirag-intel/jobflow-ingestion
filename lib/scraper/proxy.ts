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
  if (!proxyConfigured()) return false;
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
