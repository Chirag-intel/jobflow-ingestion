/**
 * Gate for the nightly GitHub Actions workflow.
 *
 * GitHub's cron is best-effort: scheduled runs have started 3–6 hours late
 * and can be dropped entirely. The workflow therefore has several schedule
 * triggers a couple of hours apart. Whichever GitHub starts first runs the
 * pipeline; the rest call this script, see that tonight's pipeline already
 * finished, and exit in under a minute.
 *
 * Looks at ingestion_runs finished since tonight's cutoff, RUN_GATE_SINCE_IST
 * (default 18:00 IST: the most recent 18:00 IST at or before now). A daytime
 * manual run therefore doesn't make the night's triggers skip. (Until 27 Dec
 * 2026 this was "the last 10 hours", and a 13:22 IST manual run would have
 * made the 19:11 and maybe the 21:11 IST triggers skip, leaving the night's
 * run to a trigger that ends near 07:00 IST.)
 *   - a `scrape` row (success or partial — partial just means some portal
 *     was skipped, e.g. the proxy is down) AND a successful `sheet-sync`
 *     that finished after it → mode=skip, tonight is done;
 *   - the scrape finished but no successful sheet sync after it (25 Dec 2026:
 *     the sync hit a statement timeout) → mode=sheet, re-run only the sheet
 *     sync (~3 min) instead of the whole ~2.5-4h pipeline;
 *   - otherwise → mode=full. A failed status check or scrape doesn't count.
 *
 * Scheduled runs are gated, and so are dispatches with the `gated` input
 * (RUN_GATED=true), which the Supabase pg_cron trigger sets. A plain manual
 * "Run workflow" always runs. If Supabase can't be reached the gate fails
 * open (mode=full).
 *
 * Writes `mode=skip|sheet|full` to $GITHUB_OUTPUT.
 */
import * as fs from 'node:fs';
import { createLogger, loadEnv } from '../lib/util';
import { getSupabase } from '../lib/supabase';

const log = createLogger('should-run');

type Mode = 'skip' | 'sheet' | 'full';

function output(mode: Mode): void {
  const file = process.env.GITHUB_OUTPUT;
  if (file) fs.appendFileSync(file, `mode=${mode}\n`);
  console.log(`mode=${mode}`);
}

// RUN_GATE_NOW (ISO time) replays the decision as of that moment — for testing.
const nowMs = process.env.RUN_GATE_NOW ? Date.parse(process.env.RUN_GATE_NOW) : Date.now();
const nowIso = new Date(nowMs).toISOString();

const IST_OFFSET_MS = 5.5 * 3_600_000;

/** The most recent `hh:mm` IST at or before `atMs`, as an epoch ms. */
export function lastCutoff(atMs: number, hhmmIst: string): number {
  const [h, m] = hhmmIst.split(':').map(Number);
  const ist = new Date(atMs + IST_OFFSET_MS);   // wall clock in IST, read via UTC getters
  let cutoff = Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate(), h, m) - IST_OFFSET_MS;
  if (cutoff > atMs) cutoff -= 86_400_000;
  return cutoff;
}

async function latestFinished(kind: string, statuses: string[], sinceIso: string): Promise<string | null> {
  const { data, error } = await getSupabase()
    .from('ingestion_runs')
    .select('finished_at')
    .eq('kind', kind)
    .in('status', statuses)
    .gte('finished_at', sinceIso)
    .lte('finished_at', nowIso)
    .order('finished_at', { ascending: false })
    .limit(1);
  if (error) throw new Error(error.message);
  return (data?.[0]?.finished_at as string | undefined) ?? null;
}

if (require.main === module) (async () => {
  loadEnv();
  const gated = process.env.RUN_GATED === 'true';
  if (process.env.GITHUB_EVENT_NAME && process.env.GITHUB_EVENT_NAME !== 'schedule' && !gated) {
    log.info(`event is ${process.env.GITHUB_EVENT_NAME}, not schedule or gated — running`);
    return output('full');
  }
  const cutoffIst = process.env.RUN_GATE_SINCE_IST ?? '18:00';
  const since = new Date(lastCutoff(nowMs, cutoffIst)).toISOString();
  try {
    const scrape = await latestFinished('scrape', ['success', 'partial'], since);
    if (!scrape) {
      log.info(`no completed scrape since ${cutoffIst} IST (${since}) — running the full pipeline`);
      return output('full');
    }
    const sheet = await latestFinished('sheet-sync', ['success'], scrape);
    if (sheet) {
      log.info(`pipeline already completed since ${cutoffIst} IST (scrape ${scrape}, sheet sync ${sheet}) — skipping this trigger`);
      return output('skip');
    }
    log.info(`scrape finished at ${scrape} but no successful sheet sync since — running the sheet sync only`);
    output('sheet');
  } catch (e) {
    log.warn(`could not check ingestion_runs (${(e as Error).message}) — running the full pipeline`);
    output('full');
  }
})();
