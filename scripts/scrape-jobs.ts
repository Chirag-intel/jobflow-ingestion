// ─────────────────────────────────────────────────────────────────────────────
//  JobFlow Ingestion – Daily scrape (direct, no Apify)
//
//  Scrapes each enabled portal directly:
//    • LinkedIn — HTTP (guest jobs API)
//    • Naukri / Indeed / Foundit — headless Chromium (Playwright), to get past
//      reCAPTCHA / Cloudflare / SPA JSON gating
//  …normalizes the output, filters to the lookback window, and upserts into
//  Supabase (keyed on job_url — re-seen jobs are refreshed, not duplicated).
//
//  Budgets (env-overridable):
//    MAX_JOBS_PER_RUN=25000  MAX_JOBS_PER_PORTAL=2500  LOOKBACK_DAYS=5
//
//  Portals run SEQUENTIALLY (conservative by design): one portal at a time,
//  one shared browser, so a 2GB VPS never runs multiple Chromium contexts at
//  once and we stay friendly to per-portal rate limits.
//
//  Usage:  npm run jobs:scrape
// ─────────────────────────────────────────────────────────────────────────────

import { PortalAdapter, SearchParams, selectPortals } from '../lib/portals';
import { closeBrowser } from '../lib/scraper/browser';
import { closeProxy } from '../lib/scraper/proxy';
import { dedupeByUrl, normalizeJob, withinLookback, NormalizedJob } from '../lib/jobNormalizer';
import { classifyRole, targetQueries } from '../lib/roleFilter';
import { finishRun, reconcileDuplicates, startRun, upsertJobs, ReconcileStats } from '../lib/supabase';
import { createLogger, envInt, envList, formatDuration, jitter, loadEnv, retry } from '../lib/util';

const log = createLogger('scrape-jobs');

interface PortalStats {
  portal: string;
  engine: string;
  rawItems: number;
  normalized: number;
  inWindow: number;
  matched: number;
  upserted: number;
  failed: number;
  error?: string;
  durationMs: number;
}

async function scrapePortal(
  portal: PortalAdapter,
  opts: { queries: string[]; locations: string[]; budget: number; lookbackDays: number },
): Promise<PortalStats> {
  const started = Date.now();
  const stats: PortalStats = {
    portal: portal.key, engine: portal.engine, rawItems: 0, normalized: 0,
    inWindow: 0, matched: 0, upserted: 0, failed: 0, durationMs: 0,
  };

  // Queryless portals (ATS boards) return their whole inventory in one pass —
  // run them ONCE, not once per query. Query-driven portals iterate combos.
  const combos = portal.usesQueries === false
    ? [{ query: '', location: opts.locations[0] ?? 'India' }]
    : opts.queries.flatMap((q) => opts.locations.map((l) => ({ query: q, location: l })));
  const perSearch = portal.usesQueries === false
    ? opts.budget
    : Math.max(10, Math.ceil(opts.budget / combos.length));
  let collected: NormalizedJob[] = [];

  for (const combo of combos) {
    if (collected.length >= opts.budget) break;
    const params: SearchParams = {
      query: combo.query,
      location: combo.location,
      lookbackDays: opts.lookbackDays,
      maxItems: Math.min(perSearch, opts.budget - collected.length),
    };

    try {
      const items = await retry(() => portal.scrape(params, log), {
        attempts: 2, baseMs: 15_000,
        label: `${portal.key} "${combo.query}" @ ${combo.location}`, log,
      });
      stats.rawItems += items.length;

      // Normalize → keep only target roles (labelling each) → keep in-window.
      // Lookback applies to high-churn SEARCH portals only. ATS company boards
      // are live-by-definition (a job on the board is open now), and often
      // posted weeks ago — a freshness window would wrongly drop valid roles.
      const applyLookback = portal.usesQueries !== false;
      const kept: NormalizedJob[] = [];
      for (const item of items) {
        const job = normalizeJob(item, portal.key);
        if (!job) continue;
        const role = classifyRole(job.job_title);
        if (!role) continue;                 // off-target title → drop
        job.matched_role = role;
        if (applyLookback && !withinLookback(job, opts.lookbackDays)) continue;
        kept.push(job);
      }
      stats.normalized += kept.length;
      stats.inWindow += kept.length;
      stats.matched += kept.length;
      collected.push(...kept);

      const label = combo.query ? `"${combo.query}" @ ${combo.location}` : '(all boards)';
      log.info(`${portal.key} ${label}: ${items.length} raw → ${kept.length} on-target in window`);
    } catch (err) {
      stats.error = (err as Error).message;
      log.error(`${portal.key} "${combo.query}" @ ${combo.location} failed after retries: ${stats.error}`);
    }

    await jitter(1_500, 4_000);
  }

  // Dedupe within this portal's haul; cross-portal + historical dedupe is
  // enforced by the job_url UNIQUE constraint at upsert time.
  collected = dedupeByUrl(collected).slice(0, opts.budget);

  // Post-dedup enrichment (e.g. LinkedIn fills full descriptions here, so we
  // only fetch detail pages for the jobs we keep).
  if (portal.hydrate && collected.length) {
    try {
      await portal.hydrate(collected, log);
    } catch (err) {
      log.warn(`${portal.key}: hydrate step failed: ${(err as Error).message}`);
    }
  }

  const { upserted, failed } = await upsertJobs(collected, log);
  stats.upserted = upserted;
  stats.failed = failed;
  stats.durationMs = Date.now() - started;
  return stats;
}

export async function runScrape(): Promise<void> {
  loadEnv();
  const started = Date.now();

  const maxPerRun = envInt('MAX_JOBS_PER_RUN', 25_000);
  const maxPerPortal = envInt('MAX_JOBS_PER_PORTAL', 5_000);
  const lookbackDays = envInt('LOOKBACK_DAYS', 5);
  // Default queries are the target-role search terms (SDE2, PM, AI roles, …).
  // Override with SCRAPE_QUERIES to hunt for something else.
  const queries = envList('SCRAPE_QUERIES', targetQueries());
  const locations = envList('SCRAPE_LOCATIONS', ['India']);

  const portals = selectPortals();
  if (portals.length === 0) {
    throw new Error('No portals enabled — check PORTALS_ENABLED');
  }
  log.info(`portals: [${portals.map((p) => `${p.key}:${p.engine}`).join(', ')}] | queries: ${queries.length} | ` +
    `locations: ${locations.length} | caps: ${maxPerPortal}/portal, ${maxPerRun}/run | lookback: ${lookbackDays}d`);

  const runId = await startRun('scrape');
  const allStats: PortalStats[] = [];
  let totalUpserted = 0;

  try {
    for (const portal of portals) {
      if (totalUpserted >= maxPerRun) {
        log.warn(`run cap ${maxPerRun} reached — skipping remaining portals`);
        break;
      }
      const budget = Math.min(maxPerPortal, maxPerRun - totalUpserted);
      const stats = await scrapePortal(portal, { queries, locations, budget, lookbackDays });
      allStats.push(stats);
      totalUpserted += stats.upserted;
      log.info(`${portal.key} done in ${formatDuration(stats.durationMs)}: ` +
        `${stats.rawItems} raw → ${stats.upserted} upserted (${stats.failed} failed)`);
    }
  } finally {
    // Always release Chromium, even if a portal throws fatally
    await closeBrowser();
  }

  // Cross-portal duplicate resolution: catches the SAME job posted on two
  // portals with two different job_urls (e.g. LinkedIn + a company's own
  // career page) — job_url uniqueness alone can't. Isolated in its own
  // try/catch so a reconciliation failure never fails the whole scrape run.
  let dedupeStats: ReconcileStats | null = null;
  try {
    dedupeStats = await reconcileDuplicates(log);
    log.info(`dedupe: ${dedupeStats.groupsWithDuplicates} fingerprint groups had duplicates — ` +
      `${dedupeStats.markedDuplicate} marked duplicate, ${dedupeStats.promotedToCanonical} promoted to canonical`);
  } catch (err) {
    log.error(`cross-portal dedupe reconciliation failed: ${(err as Error).message}`);
  }

  const hadErrors = allStats.some((s) => s.error || s.failed > 0);
  const allFailed = allStats.every((s) => s.upserted === 0);
  const summary = {
    totalUpserted,
    durationMs: Date.now() - started,
    portals: allStats,
    dedupe: dedupeStats,
    config: { maxPerRun, maxPerPortal, lookbackDays, queries, locations },
  };

  await finishRun(runId, allFailed ? 'error' : hadErrors ? 'partial' : 'success', summary,
    allFailed ? 'every portal returned zero jobs' : undefined);

  log.info(`scrape finished in ${formatDuration(summary.durationMs)} — ${totalUpserted} jobs upserted`);
  console.table(allStats.map(({ portal, engine, rawItems, matched, upserted, failed, error }) =>
    ({ portal, engine, rawItems, matched, upserted, failed, error: error?.slice(0, 50) ?? '' })));

  if (allFailed) throw new Error('scrape produced zero jobs across all portals');
}

if (require.main === module) {
  // closeProxy() on BOTH paths: its keep-alive sockets are active handles that
  // otherwise keep Node running after the work is done (see lib/scraper/proxy.ts).
  runScrape()
    .then(async () => { await closeBrowser(); await closeProxy(); })
    .catch(async (err) => {
      log.error(`fatal: ${err.message}`);
      await closeBrowser();
      await closeProxy();
      process.exit(1);
    });
}
