// ─────────────────────────────────────────────────────────────────────────────
//  JobFlow Ingestion – Google Sheets sync layer
//
//  Auth: service account (JWT). Share the target spreadsheet with
//  GOOGLE_SERVICE_ACCOUNT_EMAIL as Editor or every write will 403.
//
//  Tab strategy:
//   • "Active Jobs" / "Expired Jobs" are MIRRORS of Supabase, rewritten each
//     sync. Row-level upsert-by-job_url doesn't work for these tabs because
//     membership changes daily (a job expiring must LEAVE the Active tab, and
//     the Sheets API has no cheap keyed-delete). Supabase is the source of
//     truth; the upsert-by-job_url guarantee lives there.
//   • "Daily Delta" is append-only history: one block of rows per day with a
//     change_type column (new / expired / updated).
//
//  Rate limits: Sheets allows ~60 write requests/min/user. We chunk large
//  writes and back off on 429s.
// ─────────────────────────────────────────────────────────────────────────────

import { google, sheets_v4 } from 'googleapis';
import { DbJob } from './supabase';
import { Logger, chunk, requireEnv, retry, sleep } from './util';

export const TABS = {
  active: 'Active Jobs',
  expired: 'Expired Jobs',
  delta: 'Daily Delta',
} as const;

/** Column order for Active/Expired tabs — this is the sheet contract. */
export const SHEET_HEADERS = [
  'job_id', 'source_portal', 'job_url', 'company_name', 'company_website',
  'industry', 'company_size', 'job_title', 'employment_type',
  'experience_min', 'experience_max', 'location', 'remote_type',
  'salary_min', 'salary_max', 'salary_currency', 'posted_date', 'expiry_date',
  'job_description', 'skills', 'education', 'recruiter_name',
  'recruiter_email', 'recruiter_linkedin', 'application_link', 'status',
  'last_checked_at', 'created_at', 'updated_at',
] as const;

export const DELTA_HEADERS = ['delta_date', 'change_type', ...SHEET_HEADERS] as const;

const DESCRIPTION_CELL_LIMIT = 2_000;   // keep the sheet light; full text lives in Supabase

export function jobToRow(job: DbJob): (string | number)[] {
  return SHEET_HEADERS.map((col) => {
    const v = job[col as keyof DbJob];
    if (v == null) return '';
    if (col === 'skills') return Array.isArray(v) ? (v as string[]).join('; ') : String(v);
    if (col === 'job_description') return String(v).slice(0, DESCRIPTION_CELL_LIMIT);
    return typeof v === 'number' ? v : String(v);
  });
}

// ── Updated Scraper output (new tabs; legacy tabs above are left untouched) ───

export const UPDATED_TABS = {
  jobs: 'Updated Jobs',
  recruiters: 'Updated Recruiters',
  summary: 'Updated Summary',
} as const;

/**
 * Columns for the "Updated Jobs" tab. This is the FULL legacy column set
 * (same as SHEET_HEADERS — job_description, status, dates, all of it) with the
 * new targeting/recruiter columns added: matched_role + status up front so you
 * can see role and active/expired at a glance, recruiter_found/phone alongside
 * the existing recruiter fields.
 */
export const UPDATED_JOB_HEADERS = [
  'matched_role', 'status',
  'source_portal', 'job_id', 'job_url',
  'company_name', 'company_website', 'industry', 'company_size',
  'job_title', 'employment_type', 'experience_min', 'experience_max',
  'location', 'remote_type', 'salary_min', 'salary_max', 'salary_currency',
  'posted_date', 'expiry_date', 'job_description', 'skills', 'education',
  'recruiter_found', 'recruiter_name', 'recruiter_linkedin', 'recruiter_email',
  'recruiter_phone', 'application_link',
  'last_checked_at', 'created_at', 'updated_at',
] as const;

/** Columns for the "Updated Recruiters" tab — recruiter-identification focus. */
export const UPDATED_RECRUITER_HEADERS = [
  'recruiter_found', 'recruiter_name', 'recruiter_linkedin', 'recruiter_email',
  'recruiter_phone', 'matched_role', 'status', 'company_name', 'job_title',
  'source_portal', 'job_url',
] as const;

function cell(job: DbJob, col: string): string | number {
  const v = job[col as keyof DbJob];
  if (v == null) return '';
  if (col === 'recruiter_found') return v ? 'Yes' : 'No';
  if (col === 'skills') return Array.isArray(v) ? (v as string[]).join('; ') : String(v);
  if (col === 'job_description') return String(v).slice(0, DESCRIPTION_CELL_LIMIT);
  return typeof v === 'number' ? v : String(v);
}

export function jobToUpdatedRow(job: DbJob): (string | number)[] {
  return UPDATED_JOB_HEADERS.map((col) => cell(job, col));
}

export function jobToRecruiterRow(job: DbJob): (string | number)[] {
  return UPDATED_RECRUITER_HEADERS.map((col) => cell(job, col));
}

// ── Client ───────────────────────────────────────────────────────────────────

let sheetsClient: sheets_v4.Sheets | null = null;

export function getSheets(): sheets_v4.Sheets {
  if (!sheetsClient) {
    const auth = new google.auth.JWT({
      email: requireEnv('GOOGLE_SERVICE_ACCOUNT_EMAIL'),
      key: normalizePrivateKey(requireEnv('GOOGLE_PRIVATE_KEY')),
      scopes: ['https://www.googleapis.com/auth/spreadsheets'],
    });
    sheetsClient = google.sheets({ version: 'v4', auth });
  }
  return sheetsClient;
}

/**
 * Make the service-account private key robust across how different runtimes
 * hand it over:
 *  - dotenv (.env.local) strips wrapping quotes and may expand \n itself
 *  - GitHub Actions secrets keep wrapping quotes LITERALLY and never expand \n
 * So we strip one pair of wrapping quotes, then restore \n → newline. Without
 * this, a quoted GitHub secret arrives starting with `"` and OpenSSL throws
 * `error:1E08010C:DECODER routines::unsupported`.
 */
function normalizePrivateKey(raw: string): string {
  let key = raw.trim();
  if ((key.startsWith('"') && key.endsWith('"')) || (key.startsWith("'") && key.endsWith("'"))) {
    key = key.slice(1, -1);
  }
  return key.replace(/\\n/g, '\n');
}

export const spreadsheetId = () => requireEnv('GOOGLE_SHEET_ID');

const isRateLimit = (err: unknown) =>
  /429|rate.?limit|quota/i.test((err as Error).message ?? '');

async function sheetsCall<T>(label: string, log: Logger, fn: () => Promise<T>): Promise<T> {
  return retry(fn, {
    attempts: 5,
    baseMs: 5_000,
    label,
    log,
    // Retry rate limits and transient 5xx; permission errors (403) won't heal
    shouldRetry: (err) => isRateLimit(err) || /50[0-4]/.test((err as Error).message ?? ''),
  });
}

// ── Tab management ───────────────────────────────────────────────────────────

export async function ensureTabs(log: Logger, tabs: string[] = Object.values(TABS)): Promise<void> {
  const sheets = getSheets();
  const meta = await sheetsCall('spreadsheet metadata', log, () =>
    sheets.spreadsheets.get({ spreadsheetId: spreadsheetId() }));
  const existing = new Set(meta.data.sheets?.map((s) => s.properties?.title ?? '') ?? []);
  const missing = tabs.filter((t) => !existing.has(t));
  if (missing.length === 0) return;

  await sheetsCall('add missing tabs', log, () =>
    sheets.spreadsheets.batchUpdate({
      spreadsheetId: spreadsheetId(),
      requestBody: { requests: missing.map((title) => ({ addSheet: { properties: { title } } })) },
    }));
  log.info(`created missing tabs: ${missing.join(', ')}`);
}

// ── Writers ──────────────────────────────────────────────────────────────────

const WRITE_CHUNK_ROWS = 10_000;
// Extra rows added when a tab has to grow, so it isn't resized every night.
const GRID_HEADROOM_ROWS = 5_000;

/** A tab's current grid size, or null if the tab doesn't exist. */
export async function gridSize(tab: string, log: Logger): Promise<{ sheetId: number; rows: number; cols: number } | null> {
  const meta = await sheetsCall(`'${tab}' grid size`, log, () =>
    getSheets().spreadsheets.get({
      spreadsheetId: spreadsheetId(),
      fields: 'sheets(properties(sheetId,title,gridProperties(rowCount,columnCount)))',
    }));
  const p = meta.data.sheets?.find((s) => s.properties?.title === tab)?.properties;
  if (!p || p.sheetId == null) return null;
  return { sheetId: p.sheetId, rows: p.gridProperties?.rowCount ?? 0, cols: p.gridProperties?.columnCount ?? 0 };
}

/**
 * Grow a tab's grid so `rows` x `cols` fits. values.update never adds rows:
 * writing past the grid fails with "exceeds grid limits". That broke the
 * Dec 18 and Dec 19 syncs, once 'Updated Jobs' passed its 30,000-row grid.
 * Never shrinks a tab.
 */
async function ensureGridSize(tab: string, rows: number, cols: number, log: Logger): Promise<void> {
  const g = await gridSize(tab, log);
  if (!g || (g.rows >= rows && g.cols >= cols)) return;
  const newRows = g.rows >= rows ? g.rows : rows + GRID_HEADROOM_ROWS;
  const newCols = Math.max(g.cols, cols);
  await sheetsCall(`resize '${tab}'`, log, () =>
    getSheets().spreadsheets.batchUpdate({
      spreadsheetId: spreadsheetId(),
      requestBody: {
        requests: [{
          updateSheetProperties: {
            properties: { sheetId: g.sheetId, gridProperties: { rowCount: newRows, columnCount: newCols } },
            fields: 'gridProperties.rowCount,gridProperties.columnCount',
          },
        }],
      },
    }));
  log.info(`'${tab}': grid grown from ${g.rows}x${g.cols} to ${newRows}x${newCols}`);
}

/** Clear a tab and rewrite it with header + rows (mirror semantics). */
export async function overwriteTab(
  tab: string,
  headers: readonly string[],
  rows: (string | number)[][],
  log: Logger,
): Promise<void> {
  const sheets = getSheets();
  const id = spreadsheetId();

  await sheetsCall(`clear '${tab}'`, log, () =>
    sheets.spreadsheets.values.clear({ spreadsheetId: id, range: `'${tab}'!A:ZZ` }));

  const all = [[...headers] as (string | number)[], ...rows];
  await ensureGridSize(tab, all.length, headers.length, log);
  let startRow = 1;
  for (const part of chunk(all, WRITE_CHUNK_ROWS)) {
    await sheetsCall(`write '${tab}' rows ${startRow}–${startRow + part.length - 1}`, log, () =>
      sheets.spreadsheets.values.update({
        spreadsheetId: id,
        range: `'${tab}'!A${startRow}`,
        valueInputOption: 'RAW',
        requestBody: { values: part },
      }));
    startRow += part.length;
    await sleep(1_100);   // stay well under the per-minute write quota
  }
  log.info(`'${tab}': wrote ${rows.length} rows`);
}

/** Append rows below existing content (Daily Delta). Writes header if tab is empty. */
export async function appendRows(
  tab: string,
  headers: readonly string[],
  rows: (string | number)[][],
  log: Logger,
): Promise<void> {
  if (rows.length === 0) {
    log.info(`'${tab}': nothing to append`);
    return;
  }
  const sheets = getSheets();
  const id = spreadsheetId();

  const head = await sheetsCall(`read '${tab}' header`, log, () =>
    sheets.spreadsheets.values.get({ spreadsheetId: id, range: `'${tab}'!A1:A1` }));
  const hasHeader = Boolean(head.data.values?.length);

  const payload = hasHeader ? rows : [[...headers] as (string | number)[], ...rows];
  for (const part of chunk(payload, WRITE_CHUNK_ROWS)) {
    await sheetsCall(`append '${tab}'`, log, () =>
      sheets.spreadsheets.values.append({
        spreadsheetId: id,
        range: `'${tab}'!A1`,
        valueInputOption: 'RAW',
        insertDataOption: 'INSERT_ROWS',
        requestBody: { values: part },
      }));
    await sleep(1_100);
  }
  log.info(`'${tab}': appended ${rows.length} rows`);
}
