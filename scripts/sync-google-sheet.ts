// ─────────────────────────────────────────────────────────────────────────────
//  JobFlow Ingestion – Google Sheets sync (Updated Scraper)
//
//  Writes THREE new tabs from the targeted dataset (active jobs whose title
//  matched a target role). The legacy tabs (Active Jobs / Expired Jobs / Daily
//  Delta) are intentionally LEFT UNTOUCHED for side-by-side comparison.
//
//   • Updated Jobs       — every on-target active job, role + recruiter columns
//   • Updated Recruiters — only rows with an identifiable recruiter
//   • Updated Summary    — counts by portal, by role, recruiter-found rate
//
//  Usage:  npm run jobs:sheets
// ─────────────────────────────────────────────────────────────────────────────

import {
  UPDATED_TABS, UPDATED_JOB_HEADERS, UPDATED_RECRUITER_HEADERS,
  ensureTabs, jobToUpdatedRow, jobToRecruiterRow, overwriteTab,
} from '../lib/googleSheets';
import { DbJob, fetchTargetedActiveJobs, finishRun, startRun } from '../lib/supabase';
import { createLogger, formatDuration, loadEnv } from '../lib/util';

const log = createLogger('sync-google-sheet');

function countBy<T>(items: T[], key: (t: T) => string | null): Array<[string, number]> {
  const map = new Map<string, number>();
  for (const it of items) {
    const k = key(it) || '(unknown)';
    map.set(k, (map.get(k) ?? 0) + 1);
  }
  return [...map.entries()].sort((a, b) => b[1] - a[1]);
}

function buildSummary(jobs: DbJob[]): (string | number)[][] {
  const withRecruiter = jobs.filter((j) => j.recruiter_found).length;
  const withLinkedin = jobs.filter((j) => j.recruiter_linkedin).length;
  const withEmail = jobs.filter((j) => j.recruiter_email).length;
  const withPhone = jobs.filter((j) => j.recruiter_phone).length;
  const pct = (n: number) => (jobs.length ? `${((n / jobs.length) * 100).toFixed(1)}%` : '0%');

  const rows: (string | number)[][] = [];
  rows.push(['Metric', 'Value']);
  rows.push(['Generated at', new Date().toISOString()]);
  rows.push(['Total on-target active jobs', jobs.length]);
  rows.push(['', '']);
  rows.push(['Recruiter found', `${withRecruiter} (${pct(withRecruiter)})`]);
  rows.push(['— with LinkedIn URL', `${withLinkedin} (${pct(withLinkedin)})`]);
  rows.push(['— with email', `${withEmail} (${pct(withEmail)})`]);
  rows.push(['— with phone', `${withPhone} (${pct(withPhone)})`]);
  rows.push(['', '']);
  rows.push(['Jobs by portal', '']);
  for (const [portal, n] of countBy(jobs, (j) => j.source_portal)) rows.push([`  ${portal}`, n]);
  rows.push(['', '']);
  rows.push(['Jobs by role', '']);
  for (const [role, n] of countBy(jobs, (j) => j.matched_role)) rows.push([`  ${role}`, n]);
  return rows;
}

export async function runSheetSync(): Promise<void> {
  loadEnv();
  const started = Date.now();
  const runId = await startRun('sheet-sync');

  try {
    await ensureTabs(log, Object.values(UPDATED_TABS));

    const jobs = await fetchTargetedActiveJobs();
    const recruiterJobs = jobs.filter((j) => j.recruiter_found);
    log.info(`fetched ${jobs.length} on-target active jobs (${recruiterJobs.length} with a recruiter)`);

    await overwriteTab(UPDATED_TABS.jobs, UPDATED_JOB_HEADERS, jobs.map(jobToUpdatedRow), log);
    await overwriteTab(UPDATED_TABS.recruiters, UPDATED_RECRUITER_HEADERS, recruiterJobs.map(jobToRecruiterRow), log);

    // Summary tab: header row is baked into buildSummary, pass [] as headers
    const summaryRows = buildSummary(jobs);
    await overwriteTab(UPDATED_TABS.summary, summaryRows[0].map(String), summaryRows.slice(1), log);

    const stats = {
      updatedJobs: jobs.length,
      updatedRecruiters: recruiterJobs.length,
      recruiterFoundPct: jobs.length ? Math.round((recruiterJobs.length / jobs.length) * 100) : 0,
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
