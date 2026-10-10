// ─────────────────────────────────────────────────────────────────────────────
//  Proxy preflight — `npm run jobs:proxy-check`
//
//  Answers the three questions that otherwise only surface as a failed 2 AM
//  pipeline run:
//    1. Does PROXY_URL parse and authenticate at all?
//    2. Does traffic actually leave from a different IP than direct?
//    3. Do the portals we bought the proxy FOR now answer through it?
//
//  Exits non-zero if a proxy is configured but unusable, so it can gate a
//  deploy. Safe to run with no PROXY_URL set: it then just reports the direct
//  baseline instead of failing.
// ─────────────────────────────────────────────────────────────────────────────

import { createLogger, loadEnv } from '../lib/util';
import { closeProxy, logProxyStatus, proxyConfigured, proxyInit, shouldProxy } from '../lib/scraper/proxy';

const log = createLogger('proxy-check');

const IP_ECHO = 'https://api.ipify.org?format=json';

/** Portals the proxy is meant to unblock, with what a PASS looks like. */
const PORTAL_PROBES: { name: string; url: string; expect: string }[] = [
  { name: 'linkedin (guest api)', url: 'https://www.linkedin.com/jobs-guest/jobs/api/jobPosting/4449368639', expect: 'HTTP 200' },
  { name: 'naukri', url: 'https://www.naukri.com/data-scientist-jobs', expect: 'HTTP 200 (403 = still blocked)' },
  { name: 'foundit', url: 'https://www.foundit.in/search/data-scientist-jobs', expect: 'HTTP 200' },
  { name: 'indeed', url: 'https://in.indeed.com/jobs?q=data+scientist', expect: 'HTTP 200 (403 = Cloudflare)' },
];

async function exitIp(viaProxy: boolean): Promise<string> {
  // ipify is not in PROXY_HOSTS, so force the dispatcher on explicitly for the
  // proxied probe — otherwise both probes would report the same direct IP and
  // the comparison below would be meaningless.
  const init = viaProxy ? proxyInit('https://www.linkedin.com/') : {};
  try {
    const res = await fetch(IP_ECHO, { ...init, signal: AbortSignal.timeout(15_000) });
    if (res.status !== 200) return `unavailable (HTTP ${res.status})`;
    return (await res.json() as { ip: string }).ip;
  } catch (err) {
    return `failed (${(err as Error).message})`;
  }
}

async function probe(url: string): Promise<string> {
  const started = Date.now();
  try {
    const res = await fetch(url, {
      ...proxyInit(url),
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        'Accept-Language': 'en-IN,en;q=0.9',
      },
      signal: AbortSignal.timeout(20_000),
    });
    res.body?.cancel().catch(() => {});
    return `HTTP ${res.status} in ${Date.now() - started}ms${shouldProxy(url) ? ' [via proxy]' : ' [direct]'}`;
  } catch (err) {
    return `ERROR ${(err as Error).message}${shouldProxy(url) ? ' [via proxy]' : ' [direct]'}`;
  }
}

async function main(): Promise<void> {
  loadEnv();
  logProxyStatus(log);

  const direct = await exitIp(false);
  log.info(`direct exit IP : ${direct}`);

  if (!proxyConfigured()) {
    log.warn('PROXY_URL is not set — nothing to verify. Set it in .env.local and re-run.');
    log.info('Portal reachability from THIS machine, direct (baseline):');
    for (const p of PORTAL_PROBES) log.info(`  ${p.name.padEnd(22)} ${await probe(p.url)}`);
    return;
  }

  const viaProxy = await exitIp(true);
  log.info(`proxied exit IP: ${viaProxy}`);

  if (viaProxy.startsWith('failed') || viaProxy.startsWith('unavailable')) {
    log.error('Proxy is configured but could not be used. Check credentials/host in PROXY_URL.');
    process.exit(1);
  }
  if (viaProxy === direct) {
    log.error('Proxied requests are leaving from the SAME IP as direct ones — the proxy is ' +
      'not actually in the path. Check that PROXY_URL points at the proxy endpoint.');
    process.exit(1);
  }
  log.info('✓ proxy is in the path (exit IP differs from direct)');

  log.info('Portal reachability:');
  for (const p of PORTAL_PROBES) {
    log.info(`  ${p.name.padEnd(22)} ${await probe(p.url)}   expect: ${p.expect}`);
  }
  log.info('A 200 for naukri/foundit/indeed means those portals can now be enabled via PORTALS_ENABLED.');
}

main()
  .then(() => closeProxy())
  .catch(async (err) => {
    log.error(`fatal: ${err.message}`);
    await closeProxy();
    process.exit(1);
  });
