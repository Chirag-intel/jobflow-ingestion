// ─────────────────────────────────────────────────────────────────────────────
//  JobFlow Ingestion – Daily status check (active → expired)
//
//  Three-tier approach, cheapest first:
//   1. Auto-expire in SQL: expiry_date passed, or posted_date older than
//      JOB_MAX_AGE_DAYS (default 45) — no HTTP needed.
//   2. HTTP-check the least-recently-checked active jobs, capped at
//      STATUS_CHECK_MAX per day so the run fits a small VPS and stays polite.
//      Jobs beyond the cap are picked up on subsequent days (the queue is
//      ordered by last_checked_at ASC).
//   3. Verdicts are CONSERVATIVE: a job is only expired on strong signals
//      (404/410, a known "no longer available" phrase, a portal-known
//      expired-redirect marker, or an API-confirmed "gone" for API-backed
//      portals). Blocks (403/429/999), timeouts, and auth-walls are
//      "inconclusive" — the job stays active rather than being falsely
//      killed. Tier 1's age-based expiry is the backstop for jobs whose
//      portals always block us (e.g. LinkedIn logged-out checks).
//
//  Verification strategy is NOT one-size-fits-all across portals — each has
//  its own "how do I know this is really gone" signal, found by live
//  investigation, not assumed:
//   • LinkedIn / Greenhouse: a redirect to a listing page carries an explicit
//     query-param marker (trk=expired_jd_redirect / error=true) — checked
//     before the generic "redirected to a listing page" heuristic, which
//     would otherwise misclassify these exact redirects as inconclusive.
//   • Workday / Oracle Cloud: the stored job_url is a JS-rendered SPA page —
//     Workday's even does a client-side `window.location.href` redirect a
//     plain fetch never executes — so body-text matching can never see real
//     content there. checkApiBackedPortal() routes these two through their
//     JSON detail APIs instead (same ones hydrate() uses, URL already stored
//     in raw._workdayDetailUrl / raw._oracleDetailUrl at scrape time).
//   • Naukri / Foundit / Indeed: redirect-to-listing-page IS a reliable
//     expired signal for these (REDIRECT_MEANS_EXPIRED).
//   • Everything else: falls back to the generic checks; conservative by
//     design when no portal-specific signal is known.
//
//  Usage:  npm run jobs:status
// ─────────────────────────────────────────────────────────────────────────────

import {
  DbJob, autoExpire, expireUnseen, fetchActiveJobsForCheck, finishRun, markJobs, startRun,
} from '../lib/supabase';
import { createLogger, envInt, envList, formatDuration, jitter, loadEnv, pLimit } from '../lib/util';
import {
  closeProxy, forcedProxyInit, logProxyStatus, preflightProxy, proxyConfigured, proxyInit, proxyUsable,
} from '../lib/scraper/proxy';

const log = createLogger('update-job-status');

// 'blocked' is deliberately distinct from 'inconclusive': both leave the job
// active, but a blocked job was never actually examined, so it must NOT have
// last_checked_at stamped — see runStatusUpdate.
type Verdict = 'live' | 'expired' | 'inconclusive' | 'blocked';

// Phrases that mean "this posting is dead" on a 200 page
const EXPIRED_PATTERNS: Record<string, RegExp[]> = {
  linkedin: [/no longer accepting applications/i],
  indeed: [/this job has expired/i, /job (posting )?is no longer available/i],
  naukri: [/job.{0,60}(expired|no longer (available|active))/i],
  glassdoor: [/job (has )?expired/i],
  foundit: [/job (has )?expired/i, /no longer available/i],
  generic: [
    /this (job|position|posting) (has )?(expired|been (filled|closed|removed))/i,
    /no longer (accepting applications|available|active|hiring)/i,
    /position has been filled/i,
    /job not found/i,
  ],
};

// Portals where an expired job redirects to a search/home page
const REDIRECT_MEANS_EXPIRED = new Set(['naukri', 'foundit', 'indeed']);

const BROWSER_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-IN,en;q=0.9',
};

const BODY_LIMIT = 500_000;   // read at most 500KB of any page
const FETCH_TIMEOUT_MS = 8_000;   // portals that hang (LinkedIn) fail fast → inconclusive

function isSearchOrHomePage(url: string): boolean {
  try {
    const { pathname } = new URL(url);
    return pathname === '/' || /\/(jobs?|search|browse)(\/|$)?$/i.test(pathname) ||
      /-jobs?$/i.test(pathname);
  } catch {
    return false;
  }
}

async function fetchWithRedirects(url: string): Promise<{ status: number; finalUrl: string; body: string }> {
  let current = url;
  for (let hop = 0; hop < 4; hop++) {
    const res = await fetch(current, {
      ...proxyInit(current),   // re-evaluated per hop: a redirect can cross hosts
      headers: BROWSER_HEADERS,
      redirect: 'manual',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });

    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc) return { status: res.status, finalUrl: current, body: '' };
      current = new URL(loc, current).toString();
      continue;
    }

    let body = '';
    if (res.status === 200) {
      body = (await res.text()).slice(0, BODY_LIMIT);
    } else {
      res.body?.cancel().catch(() => {});
    }
    return { status: res.status, finalUrl: current, body };
  }
  return { status: 310, finalUrl: current, body: '' };   // too many redirects
}

/**
 * Workday and Oracle Cloud job PAGES are JavaScript-rendered shells — Workday's
 * even redirects via client-side `window.location.href`, which a plain HTTP
 * fetch never executes, so body-text matching can never detect an expired
 * posting there; it silently falls through to 'live' (a confirmed false-
 * negative, distinct from LinkedIn/Greenhouse's issue — those were a wrong
 * classification of a real signal, this is no usable signal at all via HTML).
 *
 * Both portals' JSON detail APIs — the same ones hydrate() already uses —
 * give a clean, reliable signal instead. The exact detail-check URL is
 * already stored per job (set at scrape time, see workday.ts / oraclecloud.ts)
 * in raw._workdayDetailUrl / raw._oracleDetailUrl, so no extra reconstruction
 * is needed. Confirmed live: Workday returns a plain 404 for a gone req;
 * Oracle Cloud returns 200 with an empty `items` array.
 */
async function checkApiBackedPortal(job: DbJob): Promise<Verdict | null> {
  const raw = job.raw as Record<string, unknown> | null | undefined;
  const detailUrl = job.source_portal === 'workday' ? raw?.['_workdayDetailUrl']
    : job.source_portal === 'oraclecloud' ? raw?.['_oracleDetailUrl']
    : undefined;
  if (typeof detailUrl !== 'string') return null;   // not an API-backed portal, or url missing — fall back to HTML check

  let res: Response;
  try {
    res = await fetch(detailUrl, { ...proxyInit(detailUrl), signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  } catch {
    return 'inconclusive';
  }
  if (res.status === 404 || res.status === 410) return 'expired';
  if ([401, 403, 407, 429, 503, 999].includes(res.status)) return 'inconclusive';
  if (res.status !== 200) return 'inconclusive';

  if (job.source_portal === 'oraclecloud') {
    try {
      const data = await res.json() as { items?: unknown[] };
      return !data.items || data.items.length === 0 ? 'expired' : 'live';
    } catch {
      return 'inconclusive';
    }
  }
  res.body?.cancel().catch(() => {});
  return 'live';   // workday: any other 200 from the detail API means the req still exists
}

/**
 * LinkedIn's public job PAGE is unusable for status checks from a datacenter
 * IP: GitHub Actions gets challenged/blocked on essentially every request, so
 * every LinkedIn job resolved 'inconclusive' and stayed active forever. Since
 * LinkedIn is ~98% of the pool, that meant the daily status check was doing
 * nothing at all in production — confirmed from run stats (4,907 of 5,000
 * checks inconclusive, every single day), even though the same checks pass
 * from a residential IP, which is why it kept looking fixed in local testing.
 *
 * The guest job-posting endpoint below is the same host the SCRAPER already
 * uses successfully from Actions every night, so it is reachable where the
 * job page is not, and it carries the authoritative signal verbatim
 * ("No longer accepting applications"). Verified live: present on 5/5 known-
 * closed jobs, and absent on 30/30 jobs posted within the last two days —
 * zero false positives, which is the direction that matters.
 *
 * It is still quota-limited per IP (HTTP 429, no Retry-After), hence the
 * 'blocked' verdict — see runStatusUpdate for why that must not be treated
 * as an ordinary inconclusive.
 */
const LINKEDIN_GUEST_POSTING = 'https://www.linkedin.com/jobs-guest/jobs/api/jobPosting';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * LinkedIn: one shared pace, and quick per-job retries on refusal.
 *
 * Measured, not assumed. Pausing does NOT help: in the Dec 4 manual run the
 * checker backed off with cool-downs of 30s up to 240s, and the first request
 * after every pause was still refused about half the time. It checked 30 jobs
 * in 60 minutes. Nightly runs at full speed saw 21-33% refused. So refusals
 * from GitHub's IPs behave like a per-request coin flip (IP reputation), not
 * a rate window that resets if you wait. The cure is to retry the same job a
 * few seconds later and keep the pace unchanged.
 *
 * The gate still serialises request starts across workers, so raising
 * concurrency adds parallel waiting, not extra request rate. It pauses only
 * as a safety valve, when nearly everything is refused (an outright ban),
 * for a fixed time with no escalation.
 */
class LinkedInGate {
  private nextAt = 0;
  private pauseUntil = 0;
  private recent: boolean[] = [];   // last 50 outcomes, true = refused
  requests = 0;
  refused = 0;
  pauses = 0;

  constructor(private readonly intervalMs: number, private readonly pauseMs: number) {}

  /** Wait for this request's slot. Re-checks after each sleep in case a pause began meanwhile. */
  async acquire(): Promise<void> {
    for (;;) {
      const wait = Math.max(this.nextAt, this.pauseUntil) - Date.now();
      if (wait <= 0) break;
      await sleep(wait);
    }
    this.nextAt = Date.now() + this.intervalMs * (0.75 + Math.random() * 0.5);
    this.requests++;
  }

  record(refused: boolean): void {
    if (refused) this.refused++;
    this.recent.push(refused);
    if (this.recent.length > 50) this.recent.shift();
    if (this.recent.length === 50 && this.recent.filter(Boolean).length >= 45) {
      this.pauses++;
      this.pauseUntil = Date.now() + this.pauseMs;
      this.recent = [];   // so the valve cannot fire again until 50 fresh outcomes
      log.warn(`LinkedIn refused 45+ of the last 50 checks — pausing LinkedIn for ${Math.round(this.pauseMs / 1000)}s`);
    }
  }
}

let linkedInGate: LinkedInGate | null = null;
let linkedInRetries = 2;
const linkedInStats = { retried: 0, rescuedByRetry: 0, viaProxy: 0, rescuedByProxy: 0 };
let linkedInProxyBudget = 0;

/** Set up LinkedIn pacing for a run. Exported so tests can drive checkJob with it. */
export function initLinkedInChecks(o: { intervalMs: number; pauseMs: number; retries: number; proxyMax: number }): void {
  linkedInGate = new LinkedInGate(o.intervalMs, o.pauseMs);
  linkedInRetries = o.retries;
  linkedInProxyBudget = o.proxyMax;
  Object.assign(linkedInStats, { retried: 0, rescuedByRetry: 0, viaProxy: 0, rescuedByProxy: 0 });
}

/** This run's LinkedIn counters, for the run stats (and tests). */
export function linkedInRunStats() {
  return {
    ...linkedInStats,
    requests: linkedInGate?.requests ?? 0,
    refused: linkedInGate?.refused ?? 0,
    pauses: linkedInGate?.pauses ?? 0,
  };
}

async function fetchLinkedInPosting(id: string, init: RequestInit): Promise<Verdict> {
  let res: Response;
  try {
    res = await fetch(`${LINKEDIN_GUEST_POSTING}/${id}`, {
      ...init,
      headers: BROWSER_HEADERS,
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch {
    return 'inconclusive';
  }

  if (res.status === 404 || res.status === 410) return 'expired';
  if (res.status === 429 || res.status === 999 || res.status === 403) {
    res.body?.cancel().catch(() => {});
    return 'blocked';
  }
  if (res.status !== 200) return 'inconclusive';

  const body = (await res.text()).slice(0, BODY_LIMIT);
  return /no longer accepting applications/i.test(body) ? 'expired' : 'live';
}

async function checkLinkedInGuest(job: DbJob): Promise<Verdict | null> {
  const id = job.job_url.match(/(\d{9,})/)?.[1];
  if (!id) return null;   // unrecognised URL shape — fall through to the generic HTML check
  const guestUrl = `${LINKEDIN_GUEST_POSTING}/${id}`;
  const gate = linkedInGate;

  // Direct (free), retried a few seconds apart when refused. proxyInit only
  // proxies if linkedin.com is in PROXY_HOSTS (it is not, by design).
  let verdict: Verdict = 'blocked';
  const attempts = gate ? linkedInRetries + 1 : 1;
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt > 0) {
      linkedInStats.retried++;
      await sleep(2_000 + Math.random() * 3_000);
    }
    await gate?.acquire();
    verdict = await fetchLinkedInPosting(id, proxyInit(guestUrl));
    gate?.record(verdict === 'blocked');
    if (verdict !== 'blocked') {
      if (attempt > 0) linkedInStats.rescuedByRetry++;
      return verdict;
    }
  }
  if (!gate) return verdict;

  // Still refused: one attempt from a residential exit, within the nightly cap.
  // ~17KB a check, so the default cap of 1,500 is ~25MB of proxy traffic.
  if (linkedInProxyBudget > 0 && proxyUsable()) {
    linkedInProxyBudget--;
    linkedInStats.viaProxy++;
    const viaProxy = await fetchLinkedInPosting(id, forcedProxyInit());
    // A proxy-side failure (timeout, 407) says nothing about the job: keep it
    // 'blocked' so it stays near the queue head, rather than 'inconclusive',
    // which would stamp it checked and send it to the back unexamined.
    if (viaProxy === 'live' || viaProxy === 'expired') {
      linkedInStats.rescuedByProxy++;
      verdict = viaProxy;
    }
  }
  return verdict;
}

export async function checkJob(job: DbJob): Promise<Verdict> {
  const apiVerdict = await checkApiBackedPortal(job);
  if (apiVerdict) return apiVerdict;

  if (job.source_portal === 'linkedin') {
    const guestVerdict = await checkLinkedInGuest(job);
    if (guestVerdict) return guestVerdict;
  }

  let result;
  try {
    result = await fetchWithRedirects(job.job_url);
  } catch {
    // Timeout / network error → inconclusive (job stays active). No retry:
    // retrying a hanging portal (LinkedIn) just doubles the time budget.
    return 'inconclusive';
  }

  const { status, finalUrl, body } = result;

  if (status === 404 || status === 410) return 'expired';

  // Blocked / challenged — never expire on these
  if ([401, 403, 407, 429, 503, 999].includes(status)) return 'inconclusive';

  // Some portals mark a closed posting with an explicit signal on the
  // redirect target — checked BEFORE the generic redirect-shape logic below,
  // because the target URL can ALSO happen to match the generic "looks like a
  // listing/search page" pattern, which would otherwise misclassify it as
  // inconclusive (silently keeping a genuinely-closed job "active" forever).
  // Both entries below are confirmed live, not assumed:
  //   • LinkedIn: "...jobs/some-category-jobs?trk=expired_jd_redirect" — the
  //     redirect target's PATH also matches isSearchOrHomePage()'s
  //     "-jobs$" pattern, so without this check it fell through to
  //     'inconclusive' for LinkedIn (not in REDIRECT_MEANS_EXPIRED) and NEVER
  //     reached the body-text check either. Confirmed live: ~38-50% of a
  //     sample of "active" LinkedIn jobs were actually already closed.
  //   • Greenhouse: "job-boards.greenhouse.io/{board}?error=true" — the
  //     redirect target doesn't even match isSearchOrHomePage (no /jobs or
  //     -jobs in the path), so it fell through further, to the body-text
  //     check — but the destination is just a generic "browse all openings"
  //     page with no expired-sounding text, so it silently resolved 'live'.
  // Scoped per-portal (not global): a marker like "error=true" is generic
  // enough that some other portal could use it for an unrelated reason — a
  // false "expired" is worse than a missed one, so each pattern only applies
  // to the portal it was confirmed on.
  const EXPIRED_REDIRECT_MARKERS: Record<string, RegExp> = {
    linkedin: /[?&]trk=expired_jd_redirect(?:&|$)/,
    greenhouse: /[?&]error=true(?:&|$)/,
  };
  const redirectMarker = EXPIRED_REDIRECT_MARKERS[job.source_portal];
  if (finalUrl !== job.job_url && redirectMarker?.test(finalUrl)) {
    return 'expired';
  }

  // Redirected off the posting to a search/home page
  if (finalUrl !== job.job_url && isSearchOrHomePage(finalUrl)) {
    return REDIRECT_MEANS_EXPIRED.has(job.source_portal) ? 'expired' : 'inconclusive';
  }

  if (status === 200 && body) {
    const patterns = [...(EXPIRED_PATTERNS[job.source_portal] ?? []), ...EXPIRED_PATTERNS.generic];
    if (patterns.some((re) => re.test(body))) return 'expired';
    return 'live';
  }

  return 'inconclusive';
}

export async function runStatusUpdate(): Promise<void> {
  loadEnv();
  const started = Date.now();

  const staleHours = envInt('STATUS_CHECK_STALE_HOURS', 20);
  // Was 5,000: runs reached it in 33-39 of their 45 minutes (~147 checks/min
  // from CI), so the cap, not the clock, was limiting coverage.
  const maxChecks = envInt('STATUS_CHECK_MAX', 6_000);
  // LinkedIn's guest API limits BURST RATE, not daily volume — measured
  // directly: 20-way concurrency is blocked within seconds, concurrency 5
  // draws blocks on ~25% of requests, and concurrency 3 with a ~1s gap drew
  // ZERO blocks while sustaining ~92 checks/min. The old default of 20 is
  // what made every nightly run return 345 blocked / 3 live and give up after
  // 36 seconds. (Those measurements were from a residential IP; from GitHub's
  // IPs refusals are ~20-50% at any pace, see LinkedInGate.) LinkedIn's
  // request rate is now set by LinkedInGate, not by this number: concurrency
  // only lets more jobs wait on retries in parallel. The workflow sets 6.
  const concurrency = envInt('STATUS_CHECK_CONCURRENCY', 3);
  const gapMs = envInt('STATUS_CHECK_GAP_MS', 1_000);
  const maxAgeDays = envInt('JOB_MAX_AGE_DAYS', 45);
  // Hard wall-clock cap so this step can never overrun the pipeline's budget
  // (portals like LinkedIn rate-limit checks and each can take the full
  // timeout). Whatever isn't reached this run is checked next run — the queue
  // is ordered oldest-checked-first, so nothing is starved.
  const budgetMs = envInt('STATUS_CHECK_MAX_MINUTES', 45) * 60_000;

  logProxyStatus(log);   // state plainly in the log whether a proxy was in play
  const runId = await startRun('status-check');

  // Tier 1: SQL-only expiry. Both of these scale to the whole pool because
  // they cost no HTTP at all — which is the entire point, see the header.
  // 30 days, deliberately conservative. Absence is a WEAK signal on its own:
  // sampling live LinkedIn jobs showed 40% of those unseen for 14 days were
  // still open (and 27% of jobs seen within 5 days were already closed —
  // LinkedIn's own search serves stale listings). So this is a backstop for
  // jobs the HTTP checker never manages to resolve, not the primary
  // mechanism; expireUnseen additionally requires last_checked_at to be
  // stale, so it can never overrule a recent 'live' verdict.
  const unseenDays = envInt('STATUS_UNSEEN_EXPIRY_DAYS', 30);
  const unseenExpired = await expireUnseen(unseenDays, log);
  const autoExpired = await autoExpire(maxAgeDays, log);

  // Tier 2: HTTP checks, oldest-checked first
  // Portals whose job pages give the checker no answer. Measured: Naukri,
  // Indeed and Foundit returned 'inconclusive' on every job sampled (Indeed
  // and Foundit refuse plain requests with 401/403; Naukri's page is a 38KB
  // shell). On 2 Dec they took 1,895 of the run's 5,472 checks, while stale
  // LinkedIn jobs waited. Their jobs still expire through the scrape
  // re-finding them (or not, for 30 days) and the 45-day age limit.
  const skipPortals = envList('STATUS_CHECK_SKIP_PORTALS', ['naukri', 'indeed', 'foundit', 'glassdoor']);
  const queue = await fetchActiveJobsForCheck(staleHours, maxChecks, skipPortals);
  if (skipPortals.length) log.info(`not HTTP-checking: ${skipPortals.join(', ')} (no usable signal on their job pages)`);
  log.info(`checking ${queue.length} active jobs (cap ${maxChecks}, concurrency ${concurrency}, budget ${budgetMs / 60_000}min)`);

  const deadline = Date.now() + budgetMs;
  let skipped = 0;
  const limit = pLimit(concurrency);
  const verdicts = new Map<Verdict, string[]>([['live', []], ['expired', []], ['inconclusive', []], ['blocked', []]]);

  // Blocking is a signal to SLOW DOWN, not to stop (aborting on blocks once
  // deadlocked the checker for weeks). LinkedIn — the only portal that
  // returns 'blocked' — is paced by one shared gate (see LinkedInGate); other
  // portals keep the plain per-worker gap.
  initLinkedInChecks({
    intervalMs: envInt('STATUS_LINKEDIN_INTERVAL_MS', 400),
    pauseMs: envInt('STATUS_LINKEDIN_PAUSE_SECONDS', 60) * 1000,
    retries: envInt('STATUS_LINKEDIN_RETRIES', 2),
    proxyMax: envInt('STATUS_LINKEDIN_PROXY_MAX', 1_500),
  });
  if (linkedInProxyBudget > 0 && proxyConfigured() && !(await preflightProxy(log))) linkedInProxyBudget = 0;

  await Promise.all(queue.map((job) => limit(async () => {
    if (Date.now() > deadline) { skipped++; return; }   // budget spent → leave for next run
    if (job.source_portal !== 'linkedin') await jitter(gapMs * 0.5, gapMs * 1.5);
    const verdict = await checkJob(job);
    verdicts.get(verdict)!.push(job.id);
  })));
  if (skipped) log.warn(`status budget reached — ${skipped} jobs left for next run (they stay active)`);

  const now = new Date().toISOString();
  // Blocked jobs get a BACKDATED timestamp rather than none at all.
  //
  // Leaving it null kept them at the head of a queue ordered by
  // last_checked_at ASC. Combined with the abort below, that deadlocked the
  // whole checker: the same few hundred jobs were retried and blocked every
  // night, the run gave up after ~36 seconds, and the other ~14,800 active
  // jobs were never reached at all — zero jobs checked in 24h, for weeks.
  // Backdating keeps them ahead of freshly-checked jobs but behind genuinely
  // stale ones, so the queue always advances.
  const blockedRetryBiasMs = envInt('STATUS_BLOCKED_RETRY_BIAS_HOURS', 12) * 3_600_000;
  const blockedStamp = new Date(Date.now() - blockedRetryBiasMs).toISOString();
  const expiredIds = verdicts.get('expired')!;
  // Blocked jobs are deliberately excluded: stamping last_checked_at on a job
  // we never actually managed to examine sends it to the BACK of a queue
  // ordered by last_checked_at ASC. With ~15k LinkedIn jobs and a per-run cap,
  // that is what let the same blocked jobs sit "active" indefinitely while
  // appearing to be checked daily. Leaving the timestamp alone keeps them at
  // the front until they genuinely get a verdict.
  const checkedOkIds = [...verdicts.get('live')!, ...verdicts.get('inconclusive')!];

  const expiredCount = await markJobs(expiredIds, { status: 'expired', last_checked_at: now }, log);
  await markJobs(checkedOkIds, { last_checked_at: now }, log);
  await markJobs(verdicts.get('blocked')!, { last_checked_at: blockedStamp }, log);

  const checked = queue.length - skipped;
  const stats = {
    autoExpired,
    unseenExpired,
    httpChecked: checked,
    skipped,
    live: verdicts.get('live')!.length,
    expired: expiredCount,
    inconclusive: verdicts.get('inconclusive')!.length,
    blocked: verdicts.get('blocked')!.length,
    linkedin: linkedInRunStats(),
    durationMs: Date.now() - started,
  };

  await finishRun(runId, 'success', stats);
  log.info(`status check finished in ${formatDuration(stats.durationMs)}`);
  console.table([stats]);

  // High inconclusive rate = we're being blocked; surface it loudly
  const unresolved = stats.inconclusive + stats.blocked;
  if (checked > 100 && unresolved / checked > 0.5) {
    log.warn(`>${Math.round((unresolved / checked) * 100)}% of checks did not resolve ` +
      `(${stats.inconclusive} inconclusive, ${stats.blocked} blocked) — portals are likely blocking ` +
      'this IP. Age-based expiry (JOB_MAX_AGE_DAYS) is the active backstop.');
  }
}

if (require.main === module) {
  // closeProxy() on BOTH paths: its keep-alive sockets are active handles that
  // otherwise keep Node running after the work is done (see lib/scraper/proxy.ts).
  runStatusUpdate()
    .then(() => closeProxy())
    .catch(async (err) => {
      log.error(`fatal: ${err.message}`);
      await closeProxy();
      process.exit(1);
    });
}
