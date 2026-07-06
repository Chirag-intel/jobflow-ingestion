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
import { dedupeByUrl, normalizeJob, withinLookback, NormalizedJob } from '../lib/jobNormalizer';
import { finishRun, startRun, upsertJobs } from '../lib/supabase';
import { createLogger, envInt, envList, formatDuration, jitter, loadEnv, retry } from '../lib/util';

const log = createLogger('scrape-jobs');

interface PortalStats {
  portal: string;
  engine: string;
  rawItems: number;
  normalized: number;
  inWindow: number;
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
    inWindow: 0, upserted: 0, failed: 0, durationMs: 0,
  };

  const combos = opts.queries.flatMap((q) => opts.locations.map((l) => ({ query: q, location: l })));
  const perSearch = Math.max(10, Math.ceil(opts.budget / combos.length));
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

      const normalized = items
        .map((item) => normalizeJob(item, portal.key))
        .filter((j): j is NormalizedJob => j !== null);
      stats.normalized += normalized.length;

      const fresh = normalized.filter((j) => withinLookback(j, opts.lookbackDays));
      stats.inWindow += fresh.length;
      collected.push(...fresh);

      log.info(`${portal.key} "${combo.query}" @ ${combo.location}: ${items.length} raw → ${fresh.length} in ${opts.lookbackDays}d window`);
    } catch (err) {
      stats.error = (err as Error).message;
      log.error(`${portal.key} "${combo.query}" @ ${combo.location} failed after retries: ${stats.error}`);
    }

    await jitter(2_000, 5_000);
  }

  collected = dedupeByUrl(collected).slice(0, opts.budget);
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
  const maxPerPortal = envInt('MAX_JOBS_PER_PORTAL', 2_500);
  const lookbackDays = envInt('LOOKBACK_DAYS', 5);
  const queries = envList('SCRAPE_QUERIES', [
    'software engineer', 'data analyst', 'product manager',
    'digital marketing', 'business development', 'human resources',
  ]);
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

  const hadErrors = allStats.some((s) => s.error || s.failed > 0);
  const allFailed = allStats.every((s) => s.upserted === 0);
  const summary = {
    totalUpserted,
    durationMs: Date.now() - started,
    portals: allStats,
    config: { maxPerRun, maxPerPortal, lookbackDays, queries, locations },
  };

  await finishRun(runId, allFailed ? 'error' : hadErrors ? 'partial' : 'success', summary,
    allFailed ? 'every portal returned zero jobs' : undefined);

  log.info(`scrape finished in ${formatDuration(summary.durationMs)} — ${totalUpserted} jobs upserted`);
  console.table(allStats.map(({ portal, engine, rawItems, inWindow, upserted, failed, error }) =>
    ({ portal, engine, rawItems, inWindow, upserted, failed, error: error?.slice(0, 50) ?? '' })));

  if (allFailed) throw new Error('scrape produced zero jobs across all portals');
}

if (require.main === module) {
  runScrape().catch(async (err) => {
    log.error(`fatal: ${err.message}`);
    await closeBrowser();
    process.exit(1);
  });
}
