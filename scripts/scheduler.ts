// ─────────────────────────────────────────────────────────────────────────────
//  JobFlow Ingestion – Daily scheduler (node-cron)
//
//  Runs the full pipeline once a day in IST, as one sequential job:
//    scrape → status check → sheet sync
//  Sequential because each step feeds the next, and a 2GB VPS shouldn't run
//  a headless browser and 4 HTTP-check workers simultaneously.
//
//  Each step is error-isolated: a scrape failure still lets the status check
//  and sheet sync run (yesterday's data stays fresh in the sheet).
//
//  An overlap guard skips a trigger if the previous pipeline is still going
//  (can happen if scraping is slow) — a skipped day self-heals because the
//  status-check queue is ordered by last_checked_at.
//
//  Usage:
//    npm run jobs:scheduler              # foreground
//    pm2 start "npm run jobs:scheduler" --name jobflow-ingestion   # daemon
//
//  Env:
//    PIPELINE_CRON      default '0 2 * * *'  (02:00 IST — portal low-traffic)
//    PIPELINE_TZ        default 'Asia/Kolkata'
//    RUN_ON_START=true  run the pipeline immediately on boot, then schedule
// ─────────────────────────────────────────────────────────────────────────────

import * as cron from 'node-cron';
import { runScrape } from './scrape-jobs';
import { runStatusUpdate } from './update-job-status';
import { runSheetSync } from './sync-google-sheet';
import { closeBrowser } from '../lib/scraper/browser';
import { createLogger, formatDuration, loadEnv } from '../lib/util';

const log = createLogger('scheduler');
let pipelineRunning = false;

async function runPipeline(): Promise<void> {
  if (pipelineRunning) {
    log.warn('previous pipeline still running — skipping this trigger');
    return;
  }
  pipelineRunning = true;
  const started = Date.now();
  const failures: string[] = [];

  const steps: Array<[string, () => Promise<void>]> = [
    ['scrape', runScrape],
    ['status-check', runStatusUpdate],
    ['sheet-sync', runSheetSync],
  ];

  for (const [name, step] of steps) {
    const stepStart = Date.now();
    try {
      log.info(`step '${name}' starting`);
      await step();
      log.info(`step '${name}' done in ${formatDuration(Date.now() - stepStart)}`);
    } catch (err) {
      failures.push(name);
      log.error(`step '${name}' failed: ${(err as Error).message}`);
    }
  }

  // Safety net: runScrape closes Chromium itself, but never leave it resident
  // between daily runs on a small VPS if a step threw before cleanup.
  await closeBrowser().catch(() => {});

  pipelineRunning = false;
  const verdict = failures.length === 0 ? 'success' : `completed with failures: ${failures.join(', ')}`;
  log.info(`pipeline ${verdict} (total ${formatDuration(Date.now() - started)})`);
}

function main(): void {
  loadEnv();
  const schedule = process.env.PIPELINE_CRON ?? '0 2 * * *';
  const timezone = process.env.PIPELINE_TZ ?? 'Asia/Kolkata';

  if (!cron.validate(schedule)) {
    log.error(`invalid PIPELINE_CRON expression: "${schedule}"`);
    process.exit(1);
  }

  cron.schedule(schedule, runPipeline, { timezone });
  log.info(`scheduled daily pipeline: "${schedule}" (${timezone})`);

  if (process.env.RUN_ON_START === 'true') {
    log.info('RUN_ON_START=true — running pipeline now');
    void runPipeline();
  }

  const shutdown = (signal: string) => {
    log.info(`${signal} received — ${pipelineRunning ? 'finishing current pipeline then exiting' : 'exiting'}`);
    if (!pipelineRunning) process.exit(0);
    // let the in-flight pipeline finish; cron won't fire again after exit request
    const wait = setInterval(() => {
      if (!pipelineRunning) {
        clearInterval(wait);
        process.exit(0);
      }
    }, 5_000);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

if (require.main === module) main();
