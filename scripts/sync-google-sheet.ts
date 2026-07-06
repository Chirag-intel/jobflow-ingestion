// ─────────────────────────────────────────────────────────────────────────────
//  JobFlow Ingestion – Google Sheets sync
//
//  Tabs written every run:
//   • Active Jobs  — full mirror of status='active' rows (rewritten)
//   • Expired Jobs — mirror of jobs expired in the last EXPIRED_WINDOW_DAYS
//                    (default 30; unbounded expired history would eventually
//                    blow the sheet's cell budget — Supabase keeps it all)
//   • Daily Delta  — append-only log of rows created/changed since the last
//                    26h, tagged new / expired / updated
//
//  Usage:  npm run jobs:sheets
// ─────────────────────────────────────────────────────────────────────────────

import {
  DELTA_HEADERS, SHEET_HEADERS, TABS, appendRows, ensureTabs, jobToRow, overwriteTab,
} from '../lib/googleSheets';
import { DbJob, fetchDelta, fetchJobsByStatus, finishRun, startRun } from '../lib/supabase';
import { createLogger, envInt, formatDuration, loadEnv } from '../lib/util';

const log = createLogger('sync-google-sheet');

function deltaType(job: DbJob, sinceIso: string): 'new' | 'expired' | 'updated' {
  if (job.created_at >= sinceIso) return 'new';
  if (job.status === 'expired' || job.status === 'removed') return 'expired';
  return 'updated';
}

export async function runSheetSync(): Promise<void> {
  loadEnv();
  const started = Date.now();
  const expiredWindowDays = envInt('EXPIRED_WINDOW_DAYS', 30);
  // 26h window so a slightly-late cron never leaves a gap between deltas
  const deltaSince = new Date(Date.now() - 26 * 3_600_000).toISOString();

  const runId = await startRun('sheet-sync');

  try {
    await ensureTabs(log);

    const [active, expired, delta] = await Promise.all([
      fetchJobsByStatus('active'),
      fetchJobsByStatus('expired', new Date(Date.now() - expiredWindowDays * 86_400_000).toISOString()),
      fetchDelta(deltaSince),
    ]);
    log.info(`fetched: ${active.length} active, ${expired.length} expired (${expiredWindowDays}d window), ${delta.length} delta`);

    await overwriteTab(TABS.active, SHEET_HEADERS, active.map(jobToRow), log);
    await overwriteTab(TABS.expired, SHEET_HEADERS, expired.map(jobToRow), log);

    const today = new Date().toISOString().slice(0, 10);
    await appendRows(
      TABS.delta,
      DELTA_HEADERS,
      delta.map((j) => [today, deltaType(j, deltaSince), ...jobToRow(j)]),
      log,
    );

    const stats = {
      activeRows: active.length,
      expiredRows: expired.length,
      deltaRows: delta.length,
      durationMs: Date.now() - started,
    };
    await finishRun(runId, 'success', stats);
    log.info(`sheet sync finished in ${formatDuration(stats.durationMs)}`);
    console.table([stats]);
  } catch (err) {
    await finishRun(runId, 'error', { durationMs: Date.now() - started }, (err as Error).message);
    throw err;
  }
}

if (require.main === module) {
  runSheetSync().catch((err) => {
    log.error(`fatal: ${err.message}`);
    process.exit(1);
  });
}
