/**
 * Gate for the nightly GitHub Actions workflow.
 *
 * GitHub's cron is best-effort: scheduled runs have started 3–6 hours late
 * and can be dropped entirely. The workflow therefore has several schedule
 * triggers a couple of hours apart. Whichever GitHub starts first runs the
 * pipeline; the rest call this script, see that tonight's pipeline already
 * finished, and exit in under a minute.
 *
 * "Already finished" = within the last RUN_GATE_HOURS (default 10) there is
 * both a `scrape` row (success or partial — partial just means some portal
 * was skipped, e.g. the proxy is down) and a successful `sheet-sync` row in
 * ingestion_runs. A run that failed doesn't count, so a later trigger retries.
 *
 * Only scheduled runs are gated: a manual "Run workflow" always runs. If
 * Supabase can't be reached the gate fails open (runs the pipeline).
 *
 * Writes `skip=true|false` to $GITHUB_OUTPUT.
 */
import * as fs from 'node:fs';
import { createLogger, loadEnv } from '../lib/util';
import { getSupabase } from '../lib/supabase';

const log = createLogger('should-run');

function output(skip: boolean): void {
  const file = process.env.GITHUB_OUTPUT;
  if (file) fs.appendFileSync(file, `skip=${skip}\n`);
  console.log(`skip=${skip}`);
}

async function latestFinished(kind: string, statuses: string[], sinceIso: string): Promise<string | null> {
  const { data, error } = await getSupabase()
    .from('ingestion_runs')
    .select('finished_at')
    .eq('kind', kind)
    .in('status', statuses)
    .gte('finished_at', sinceIso)
    .order('finished_at', { ascending: false })
    .limit(1);
  if (error) throw new Error(error.message);
  return (data?.[0]?.finished_at as string | undefined) ?? null;
}

(async () => {
  loadEnv();
  if (process.env.GITHUB_EVENT_NAME && process.env.GITHUB_EVENT_NAME !== 'schedule') {
    log.info(`event is ${process.env.GITHUB_EVENT_NAME}, not schedule — running`);
    return output(false);
  }
  const hours = Number(process.env.RUN_GATE_HOURS ?? 10);
  const since = new Date(Date.now() - hours * 3_600_000).toISOString();
  try {
    const scrape = await latestFinished('scrape', ['success', 'partial'], since);
    const sheet = await latestFinished('sheet-sync', ['success'], since);
    if (scrape && sheet) {
      log.info(`pipeline already completed in the last ${hours}h (scrape ${scrape}, sheet sync ${sheet}) — skipping this trigger`);
      return output(true);
    }
    log.info(`no completed pipeline in the last ${hours}h — running`);
    output(false);
  } catch (e) {
    log.warn(`could not check ingestion_runs (${(e as Error).message}) — running anyway`);
    output(false);
  }
})();
