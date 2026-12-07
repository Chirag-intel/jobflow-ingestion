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
//    MAX_JOBS_PER_RUN=25000  MAX_JOBS_PER_PORTAL=12000  LOOKBACK_DAYS=5
//    SCRAPE_PORTAL_MAX_MINUTES=40  — wall-clock cap per portal, so the combo
//    list can never push the pipeline past the workflow's timeout.
//
//  Locations: searching "India" alone under-returns, because LinkedIn caps
//  pagination depth per search. The default is therefore "India" plus a
//  rotating pair of city searches (SCRAPE_CITIES_PER_RUN), cycling through
//  INDIA_CITIES so the whole list is covered every few nights. Both the city
//  list AND the combo order rotate daily — see the comments on each, the
//  combo rotation is what stops the budget starving the tail of the query
//  list. Set SCRAPE_LOCATIONS to pin locations and disable the rotation.
//
//  Portals run SEQUENTIALLY (conservative by design): one portal at a time,
//  one shared browser, so a 2GB VPS never runs multiple Chromium contexts at
//  once and we stay friendly to per-portal rate limits.
//
//  Usage:  npm run jobs:scrape
// ─────────────────────────────────────────────────────────────────────────────

import { PortalAdapter, SearchParams, selectPortals } from '../lib/portals';
import { closeBrowser, transferredBytes } from '../lib/scraper/browser';
import { closeProxy, preflightProxy, proxyConfigured, proxyDownWhy } from '../lib/scraper/proxy';
import { dedupeByUrl, normalizeJob, withinLookback, NormalizedJob } from '../lib/jobNormalizer';
import { QuerySet, classifyRole, targetQueries } from '../lib/roleFilter';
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
  /** True when the portal's wall-clock budget cut the combo list short. */
  timedOut?: boolean;
  /** Browser portals: MB transferred, i.e. metered proxy traffic. */
  browserMB?: number;
  durationMs: number;
}

/**
 * India tech hubs, each verified to resolve on LinkedIn's guest search.
 *
 * Searching "India" alone does NOT return everything in India: LinkedIn caps
 * how deep any single search can paginate, so a country-wide query silently
 * truncates. Measured live for "Machine Learning Engineer" — India-wide gave
 * 70 unique jobs, while the same query run per-city surfaced 147 MORE that
 * the country search never showed (Bengaluru alone held 44 of them). Roughly
 * 3x the coverage, from the portal that is ~98% of the pool.
 */
const METRO_CITIES = [
  'Bengaluru, Karnataka, India',
  'Hyderabad, Telangana, India',
  'Pune, Maharashtra, India',
  'Mumbai, Maharashtra, India',
  'Gurugram, Haryana, India',
  'Delhi, India',
  'Noida, Uttar Pradesh, India',
  'Chennai, Tamil Nadu, India',
  'Kolkata, West Bengal, India',
  'Ahmedabad, Gujarat, India',
];

/**
 * Where JobFlow's candidates actually are. From the 95 parsed CVs behind
 * ingestion/role-queries.json, the top locations are Raipur (37 candidates),
 * Pune (34), Indore (33) and Bhopal (28) — i.e. the Chhattisgarh/Madhya
 * Pradesh belt outranks every metro except Pune. These run far more often
 * than the rest, because a job in a city with no candidates helps nobody.
 */
const PRIORITY_CITIES = [
  'Raipur, Chhattisgarh, India',
  'Bhilai, Chhattisgarh, India',
  'Bilaspur, Chhattisgarh, India',
  'Indore, Madhya Pradesh, India',
  'Bhopal, Madhya Pradesh, India',
  'Jabalpur, Madhya Pradesh, India',
  'Gwalior, Madhya Pradesh, India',
  'Nagpur, Maharashtra, India',
  'Bhubaneswar, Odisha, India',
  'Ranchi, Jharkhand, India',
  'Patna, Bihar, India',
];

/** Larger tier-2 markets — real volume, but fewer of our candidates. */
const OTHER_TIER2_CITIES = [
  'Lucknow, Uttar Pradesh, India',
  'Kanpur, Uttar Pradesh, India',
  'Jaipur, Rajasthan, India',
  'Chandigarh, India',
  'Dehradun, Uttarakhand, India',
  'Vadodara, Gujarat, India',
  'Surat, Gujarat, India',
  'Nashik, Maharashtra, India',
  'Kochi, Kerala, India',
  'Thiruvananthapuram, Kerala, India',
  'Coimbatore, Tamil Nadu, India',
  'Visakhapatnam, Andhra Pradesh, India',
  'Vijayawada, Andhra Pradesh, India',
  'Mysuru, Karnataka, India',
  'Guwahati, Assam, India',
];

/** Metros + larger tier-2, rotated slowly behind the priority tier. */
const INDIA_CITIES = [...METRO_CITIES, ...OTHER_TIER2_CITIES];

/**
 * Cities ROTATE rather than all running nightly, because combos are the
 * product of queries × locations: all 10 cities against ~30 queries is 300
 * searches, several hours of wall clock, well past the workflow's timeout.
 * A couple of cities per night keeps each run short while covering the whole
 * list over a cycle — and since jobs persist in Supabase, coverage
 * accumulates instead of resetting.
 *
 * 'India' is always included: it catches remote/unspecified-location postings
 * and any hub outside the list, so rotation only ever adds to the baseline.
 */
function rotatingLocations(perRun: number): string[] {
  const dayIndex = Math.floor(Date.now() / 86_400_000);

  // Priority tier: half the list each night, so every priority city comes
  // round every 2 nights. Plain rotation at 2/night across all 36 cities
  // would be an 18-night cycle — far too slow for the cities where most
  // candidates actually live.
  const prioPerRun = envInt('SCRAPE_PRIORITY_CITIES_PER_RUN', Math.ceil(PRIORITY_CITIES.length / 2));
  const prioStart = (dayIndex * prioPerRun) % PRIORITY_CITIES.length;
  const priority = Array.from({ length: Math.min(prioPerRun, PRIORITY_CITIES.length) },
    (_, i) => PRIORITY_CITIES[(prioStart + i) % PRIORITY_CITIES.length]);

  // Everything else rotates slowly underneath.
  const n = Math.max(0, Math.min(perRun, INDIA_CITIES.length));
  const start = n ? (dayIndex * n) % INDIA_CITIES.length : 0;
  const rest = Array.from({ length: n }, (_, i) => INDIA_CITIES[(start + i) % INDIA_CITIES.length]);

  return ['India', ...priority, ...rest];
}

/**
 * Which roles a portal searches. Each search costs time, and for Naukri proxy
 * bandwidth, so a portal only searches the roles it is good at: Naukri the
 * entry-level set, LinkedIn the senior set. Searching all 192 roles in all 9
 * locations on every portal is ~1,700 searches, a 21-night cycle for Naukri.
 * Override per portal with SCRAPE_QUERY_SET_<PORTAL>=senior|mass|all.
 */
const DEFAULT_QUERY_SET: Record<string, QuerySet> = {
  linkedin: 'senior', iimjobs: 'senior',
  naukri: 'mass', foundit: 'mass', indeed: 'mass', glassdoor: 'mass', shine: 'mass', workindia: 'mass',
};

/** Portals whose search ignores location: searching per city only repeats it. */
const NATIONAL_ONLY = new Set(['iimjobs']);

function querySetFor(portalKey: string): QuerySet {
  const v = process.env[`SCRAPE_QUERY_SET_${portalKey.toUpperCase()}`]?.trim();
  if (v === 'senior' || v === 'mass' || v === 'all') return v;
  return DEFAULT_QUERY_SET[portalKey] ?? 'all';
}

/**
 * Senior roles are concentrated in the metros, so they skip the tier-2
 * priority tier: India plus the slow rotation only. The entry-level (or 'all')
 * set gets the full rotation, priority cities included.
 */
function locationsFor(set: QuerySet, perRun: number): string[] {
  if (set !== 'senior') return rotatingLocations(perRun);
  const dayIndex = Math.floor(Date.now() / 86_400_000);
  const n = Math.max(0, Math.min(perRun, INDIA_CITIES.length));
  const start = n ? (dayIndex * n) % INDIA_CITIES.length : 0;
  return ['India', ...Array.from({ length: n }, (_, i) => INDIA_CITIES[(start + i) % INDIA_CITIES.length])];
}

async function scrapePortal(
  portal: PortalAdapter,
  opts: { queries: string[]; locations: string[]; budget: number; lookbackDays: number },
): Promise<PortalStats> {
  const started = Date.now();
  const bytesAtStart = transferredBytes();
  const stats: PortalStats = {
    portal: portal.key, engine: portal.engine, rawItems: 0, normalized: 0,
    inWindow: 0, matched: 0, upserted: 0, failed: 0, durationMs: 0,
  };

  // Queryless portals (ATS boards) return their whole inventory in one pass —
  // run them ONCE, not once per query. Query-driven portals iterate combos.
  const allCombos = portal.usesQueries === false
    ? [{ query: '', location: opts.locations[0] ?? 'India' }]
    : opts.queries.flatMap((q) => opts.locations.map((l) => ({ query: q, location: l })));

  // Rotate the STARTING POINT each day. The wall-clock budget below will often
  // cut the list short, and combos are generated query-major — so a fixed
  // order would run the first N queries every single night and leave the tail
  // of the role list permanently unscraped. Starting at a different offset
  // each day gives every query/location pair its turn across runs.
  const comboOffset = allCombos.length
    ? (Math.floor(Date.now() / 86_400_000) * 7) % allCombos.length
    : 0;
  const combos = [...allCombos.slice(comboOffset), ...allCombos.slice(0, comboOffset)];

  // perSearch divides the count budget across combos, so ADDING LOCATIONS
  // WITHOUT RAISING THE BUDGET makes every search shallower rather than
  // collecting more overall. The floor stops city-level searches being
  // starved to uselessness when the combo count is high (30 queries × 8
  // cities = 240 combos would otherwise allow ~21 jobs each).
  const perSearch = portal.usesQueries === false
    ? opts.budget
    : Math.max(envInt('SCRAPE_MIN_PER_SEARCH', 40), Math.ceil(opts.budget / allCombos.length));

  // Wall-clock guard. Until now scrapePortal had only a COUNT budget, so the
  // run length was whatever the combo list happened to take — fine at 30
  // combos (~35min for LinkedIn), but a larger location list could push the
  // pipeline past the workflow's timeout-minutes and have GitHub kill the job
  // mid-run, so status-check and sheet-sync would never execute. Same guard
  // the Workday and Oracle Cloud adapters already apply internally.
  // Unreached combos are not lost: the location rotation means a different
  // slice runs tomorrow, and jobs persist in Supabase across runs.
  // Per-portal override first, then the shared default. Portals are not
  // interchangeable: LinkedIn carries ~190 queries across 9 locations and
  // wants every minute it can get, while a browser portal at the same budget
  // would push the pipeline past the workflow timeout. Setting one global
  // number high enough for LinkedIn would silently arm that footgun the next
  // time a browser portal is switched on.
  const portalBudgetMs = envInt(
    `SCRAPE_PORTAL_MAX_MINUTES_${portal.key.toUpperCase()}`,
    envInt('SCRAPE_PORTAL_MAX_MINUTES', 40),
  ) * 60_000;
  const deadline = started + portalBudgetMs;
  let ranCombos = 0;

  let collected: NormalizedJob[] = [];

  for (const combo of combos) {
    if (collected.length >= opts.budget) break;
    if (Date.now() > deadline) {
      log.warn(`${portal.key}: ${portalBudgetMs / 60_000}min budget reached after ${ranCombos}/${combos.length} ` +
        'searches — remaining combos roll to the next run');
      stats.timedOut = true;
      break;
    }
    ranCombos++;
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

    const abort = portal.abortReason?.();
    if (abort) {
      stats.error = abort;
      log.warn(`${portal.key}: ${abort}`);
      break;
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
  if (portal.engine === 'browser') {
    stats.browserMB = Math.round((transferredBytes() - bytesAtStart) / 10485.76) / 100;
    log.info(`${portal.key}: ${stats.browserMB} MB transferred through the browser (proxy traffic)`);
  }
  stats.durationMs = Date.now() - started;
  return stats;
}

export async function runScrape(): Promise<void> {
  loadEnv();
  const started = Date.now();

  const maxPerRun = envInt('MAX_JOBS_PER_RUN', 25_000);
  // Raised from 5,000: LinkedIn was collecting 4,626 raw items against the old
  // cap, i.e. the CAP was the ceiling, not supply — so the city rotation would
  // only have redistributed the same total instead of adding to it. Safe to
  // raise now that scrapePortal enforces a wall-clock budget as well.
  const maxPerPortal = envInt('MAX_JOBS_PER_PORTAL', 12_000);
  const lookbackDays = envInt('LOOKBACK_DAYS', 5);
  // Per-portal freshness window. 5 days suits LinkedIn, where postings turn
  // over fast. Naukri's city searches return mostly older but still-open
  // jobs (median age 20 days in Raipur, 79 in Indore), and the 5-day window
  // dropped 16 of 20 and 41 of 45. Must stay under JOB_MAX_AGE_DAYS (45), or
  // the status check expires the job the next night.
  const DEFAULT_LOOKBACK: Record<string, number> = { naukri: 30, foundit: 30, shine: 30, workindia: 30, iimjobs: 30 };
  const lookbackFor = (key: string) =>
    envInt(`LOOKBACK_DAYS_${key.toUpperCase()}`, DEFAULT_LOOKBACK[key] ?? lookbackDays);
  // Explicit SCRAPE_QUERIES / SCRAPE_LOCATIONS apply to every portal and
  // replace the per-portal sets below.
  const explicitQueries = envList('SCRAPE_QUERIES', []);
  const explicitLocations = envList('SCRAPE_LOCATIONS', []);
  const citiesPerRun = envInt('SCRAPE_CITIES_PER_RUN', 2);
  const planFor = (portal: PortalAdapter) => {
    const set = querySetFor(portal.key);
    return {
      set,
      queries: explicitQueries.length ? explicitQueries : targetQueries(set),
      locations: explicitLocations.length ? explicitLocations
        : NATIONAL_ONLY.has(portal.key) ? ['India'] : locationsFor(set, citiesPerRun),
    };
  };

  const portals = selectPortals();
  if (portals.length === 0) {
    throw new Error('No portals enabled — check PORTALS_ENABLED');
  }
  log.info(`portals: [${portals.map((p) => `${p.key}:${p.engine}`).join(', ')}] | ` +
    `caps: ${maxPerPortal}/portal, ${maxPerRun}/run | lookback: ${lookbackDays}d`);

  const runId = await startRun('scrape');
  const allStats: PortalStats[] = [];
  let totalUpserted = 0;

  // Browser portals (Naukri/Indeed/Foundit/Glassdoor) are only reachable via
  // the proxy from GitHub's IPs. If it fails preflight, skip them instead of
  // letting each burn its whole budget on failed page loads.
  const proxyOk = proxyConfigured() ? await preflightProxy(log) : false;
  const skippedForProxy: string[] = [];

  try {
    for (const portal of portals) {
      if (totalUpserted >= maxPerRun) {
        log.warn(`run cap ${maxPerRun} reached — skipping remaining portals`);
        break;
      }
      if (portal.engine === 'browser' && proxyConfigured() && !proxyOk) {
        skippedForProxy.push(portal.key);
        allStats.push({
          portal: portal.key, engine: portal.engine, rawItems: 0, normalized: 0, matched: 0,
          inWindow: 0, upserted: 0, failed: 0, durationMs: 0,
          error: `skipped: proxy unusable (${proxyDownWhy()})`,
        } as PortalStats);
        continue;
      }
      const budget = Math.min(maxPerPortal, maxPerRun - totalUpserted);
      const { set, queries, locations } = planFor(portal);
      if (portal.usesQueries !== false) {
        log.info(`${portal.key}: ${explicitQueries.length ? 'explicit' : set} queries (${queries.length}) x ` +
          `${locations.length} locations: ${locations.join(' | ')}`);
      }
      const stats = await scrapePortal(portal, { queries, locations, budget, lookbackDays: lookbackFor(portal.key) });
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
    proxy: !proxyConfigured() ? 'none' : proxyOk ? 'ok' : `DOWN: ${proxyDownWhy()}`,
    config: {
      maxPerRun, maxPerPortal, lookbackDays,
      plans: Object.fromEntries(portals.filter((p) => p.usesQueries !== false).map((p) => {
        const { set, queries, locations } = planFor(p);
        return [p.key, { set, queries: queries.length, locations }];
      })),
    },
  };

  await finishRun(runId, allFailed ? 'error' : hadErrors ? 'partial' : 'success', summary,
    allFailed ? 'every portal returned zero jobs'
      : skippedForProxy.length ? `proxy down (${proxyDownWhy()}); skipped ${skippedForProxy.join(', ')}`
      : undefined);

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
