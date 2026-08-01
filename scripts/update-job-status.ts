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
//      (404/410, a known "no longer available" phrase, or a portal-known
//      expired-redirect). Blocks (403/429/999), timeouts, and auth-walls are
//      "inconclusive" — the job stays active rather than being falsely
//      killed. Tier 1's age-based expiry is the backstop for jobs whose
//      portals always block us (e.g. LinkedIn logged-out checks).
//
//  Usage:  npm run jobs:status
// ─────────────────────────────────────────────────────────────────────────────

import {
  DbJob, autoExpire, fetchActiveJobsForCheck, finishRun, markJobs, startRun,
} from '../lib/supabase';
import { createLogger, envInt, formatDuration, jitter, loadEnv, pLimit } from '../lib/util';

const log = createLogger('update-job-status');

type Verdict = 'live' | 'expired' | 'inconclusive';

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

export async function checkJob(job: DbJob): Promise<Verdict> {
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
  const maxChecks = envInt('STATUS_CHECK_MAX', 5_000);
  const concurrency = envInt('STATUS_CHECK_CONCURRENCY', 20);
  const maxAgeDays = envInt('JOB_MAX_AGE_DAYS', 45);
  // Hard wall-clock cap so this step can never overrun the pipeline's budget
  // (portals like LinkedIn rate-limit checks and each can take the full
  // timeout). Whatever isn't reached this run is checked next run — the queue
  // is ordered oldest-checked-first, so nothing is starved.
  const budgetMs = envInt('STATUS_CHECK_MAX_MINUTES', 25) * 60_000;

  const runId = await startRun('status-check');

  // Tier 1: SQL-only expiry
  const autoExpired = await autoExpire(maxAgeDays, log);

  // Tier 2: HTTP checks, oldest-checked first
  const queue = await fetchActiveJobsForCheck(staleHours, maxChecks);
  log.info(`checking ${queue.length} active jobs (cap ${maxChecks}, concurrency ${concurrency}, budget ${budgetMs / 60_000}min)`);

  const deadline = Date.now() + budgetMs;
  let skipped = 0;
  const limit = pLimit(concurrency);
  const verdicts = new Map<Verdict, string[]>([['live', []], ['expired', []], ['inconclusive', []]]);

  await Promise.all(queue.map((job) => limit(async () => {
    if (Date.now() > deadline) { skipped++; return; }   // budget spent → leave for next run
    await jitter(100, 400);   // light politeness delay
    const verdict = await checkJob(job);
    verdicts.get(verdict)!.push(job.id);
  })));
  if (skipped) log.warn(`status budget reached — ${skipped} jobs left for next run (they stay active)`);

  const now = new Date().toISOString();
  const expiredIds = verdicts.get('expired')!;
  const checkedOkIds = [...verdicts.get('live')!, ...verdicts.get('inconclusive')!];

  const expiredCount = await markJobs(expiredIds, { status: 'expired', last_checked_at: now }, log);
  await markJobs(checkedOkIds, { last_checked_at: now }, log);

  const checked = queue.length - skipped;
  const stats = {
    autoExpired,
    httpChecked: checked,
    skipped,
    live: verdicts.get('live')!.length,
    expired: expiredCount,
    inconclusive: verdicts.get('inconclusive')!.length,
    durationMs: Date.now() - started,
  };

  await finishRun(runId, 'success', stats);
  log.info(`status check finished in ${formatDuration(stats.durationMs)}`);
  console.table([stats]);

  // High inconclusive rate = we're being blocked; surface it loudly
  if (checked > 100 && stats.inconclusive / checked > 0.5) {
    log.warn(`>${Math.round((stats.inconclusive / checked) * 100)}% of checks were inconclusive — ` +
      'portals may be blocking the IP. Age-based expiry (JOB_MAX_AGE_DAYS) is the active backstop.');
  }
}

if (require.main === module) {
  runStatusUpdate().catch((err) => {
    log.error(`fatal: ${err.message}`);
    process.exit(1);
  });
}
