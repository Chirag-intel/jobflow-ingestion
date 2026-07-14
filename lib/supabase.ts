// ─────────────────────────────────────────────────────────────────────────────
//  JobFlow Ingestion – Supabase data layer (service-role)
//
//  Distinct from lib/supabaseClient.js (the Next.js app's anon-key REST
//  client): ingestion needs the service-role key (bypasses RLS), batch
//  upserts, and keyset pagination over tens of thousands of rows, so the
//  official SDK is the right tool here.
// ─────────────────────────────────────────────────────────────────────────────

import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { NormalizedJob } from './jobNormalizer';
import { Logger, chunk, requireEnv, retry } from './util';

let client: SupabaseClient | null = null;

export function getSupabase(): SupabaseClient {
  if (!client) {
    client = createClient(
      requireEnv('SUPABASE_URL'),
      requireEnv('SUPABASE_SERVICE_ROLE_KEY'),
      { auth: { persistSession: false } },
    );
  }
  return client;
}

// The row as it comes back from the DB (status can be any lifecycle value)
export interface DbJob extends Omit<NormalizedJob, 'status'> {
  id: string;
  status: 'active' | 'expired' | 'removed';
  created_at: string;
  updated_at: string;
}

const UPSERT_BATCH = 500;

/**
 * Upsert normalized jobs keyed on job_url. Re-seeing a job refreshes its
 * fields, flips status back to 'active', and bumps last_checked_at;
 * created_at is never sent so the original insert time survives updates.
 */
export async function upsertJobs(jobs: NormalizedJob[], log: Logger): Promise<{ upserted: number; failed: number }> {
  const sb = getSupabase();
  let upserted = 0;
  let failed = 0;

  for (const batch of chunk(jobs, UPSERT_BATCH)) {
    try {
      await retry(async () => {
        const { error } = await sb.from('jobs').upsert(batch, {
          onConflict: 'job_url',
          ignoreDuplicates: false,
        });
        if (error) throw new Error(`upsert failed: ${error.message}`);
      }, { attempts: 3, label: 'jobs upsert batch', log });
      upserted += batch.length;
    } catch (err) {
      failed += batch.length;
      log.error(`dropped batch of ${batch.length} jobs: ${(err as Error).message}`);
    }
  }
  return { upserted, failed };
}

const PAGE = 1000;

/** Page through jobs matching a filter. Applies `build` to each query page. */
async function fetchAllPages<T>(
  build: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>,
  maxRows = Infinity,
): Promise<T[]> {
  const rows: T[] = [];
  for (let from = 0; rows.length < maxRows; from += PAGE) {
    const { data, error } = await build(from, from + PAGE - 1);
    if (error) throw new Error(`Supabase fetch failed: ${error.message}`);
    if (!data || data.length === 0) break;
    rows.push(...data);
    if (data.length < PAGE) break;
  }
  return rows.slice(0, maxRows);
}

/** Active jobs least-recently-checked first — the status checker's work queue. */
export async function fetchActiveJobsForCheck(staleHours: number, maxRows: number): Promise<DbJob[]> {
  const sb = getSupabase();
  const cutoff = new Date(Date.now() - staleHours * 3_600_000).toISOString();
  return fetchAllPages<DbJob>(
    (from, to) => sb.from('jobs')
      .select('*')
      .eq('status', 'active')
      .or(`last_checked_at.is.null,last_checked_at.lt.${cutoff}`)
      .order('last_checked_at', { ascending: true, nullsFirst: true })
      .range(from, to),
    maxRows,
  );
}

export async function fetchJobsByStatus(status: DbJob['status'], sinceUpdatedIso?: string): Promise<DbJob[]> {
  const sb = getSupabase();
  return fetchAllPages<DbJob>((from, to) => {
    let q = sb.from('jobs').select('*').eq('status', status);
    if (sinceUpdatedIso) q = q.gte('updated_at', sinceUpdatedIso);
    return q.order('posted_date', { ascending: false, nullsFirst: false }).range(from, to);
  });
}

/**
 * On-target jobs (matched_role set) — the Updated Scraper's output. Includes
 * ACTIVE jobs plus jobs EXPIRED within `expiredWindowDays` so the sheet keeps
 * the active/expired distinction (like the legacy tabs). Excludes legacy rows
 * (matched_role null). Active first, then by recency.
 */
export async function fetchTargetedJobs(expiredWindowDays = 30): Promise<DbJob[]> {
  const sb = getSupabase();
  const expiredSince = new Date(Date.now() - expiredWindowDays * 86_400_000).toISOString();

  const active = await fetchAllPages<DbJob>(
    (from, to) => sb.from('jobs')
      .select('*')
      .eq('status', 'active')
      .not('matched_role', 'is', null)
      .order('recruiter_found', { ascending: false })
      .order('posted_date', { ascending: false, nullsFirst: false })
      .range(from, to),
  );
  const expired = await fetchAllPages<DbJob>(
    (from, to) => sb.from('jobs')
      .select('*')
      .eq('status', 'expired')
      .not('matched_role', 'is', null)
      .gte('updated_at', expiredSince)
      .order('updated_at', { ascending: false })
      .range(from, to),
  );
  return [...active, ...expired];
}

/** Jobs created or touched since `sinceIso` — feeds the Daily Delta tab. */
export async function fetchDelta(sinceIso: string): Promise<DbJob[]> {
  const sb = getSupabase();
  return fetchAllPages<DbJob>(
    (from, to) => sb.from('jobs')
      .select('*')
      .gte('updated_at', sinceIso)
      .order('updated_at', { ascending: false })
      .range(from, to),
  );
}

const UPDATE_ID_BATCH = 200;

/** Set status + last_checked_at for a set of job ids, in id-chunks. */
export async function markJobs(
  ids: string[],
  patch: { status?: DbJob['status']; last_checked_at: string },
  log: Logger,
): Promise<number> {
  if (ids.length === 0) return 0;
  const sb = getSupabase();
  let updated = 0;
  for (const batch of chunk(ids, UPDATE_ID_BATCH)) {
    try {
      await retry(async () => {
        const { error } = await sb.from('jobs').update(patch).in('id', batch);
        if (error) throw new Error(error.message);
      }, { attempts: 3, label: 'jobs status update batch', log });
      updated += batch.length;
    } catch (err) {
      log.error(`failed to update ${batch.length} jobs: ${(err as Error).message}`);
    }
  }
  return updated;
}

/** Bulk-expire without HTTP checks: expiry passed, or listing too old to trust. */
export async function autoExpire(maxAgeDays: number, log: Logger): Promise<number> {
  const sb = getSupabase();
  const today = new Date().toISOString().slice(0, 10);
  const oldest = new Date(Date.now() - maxAgeDays * 86_400_000).toISOString().slice(0, 10);
  let expired = 0;

  for (const [label, apply] of [
    ['expiry_date passed', (q: ReturnType<typeof sb.from>) =>
      q.update({ status: 'expired', last_checked_at: new Date().toISOString() })
        .eq('status', 'active').lt('expiry_date', today).select('id')],
    [`older than ${maxAgeDays} days`, (q: ReturnType<typeof sb.from>) =>
      q.update({ status: 'expired', last_checked_at: new Date().toISOString() })
        .eq('status', 'active').lt('posted_date', oldest).select('id')],
  ] as const) {
    const { data, error } = await apply(sb.from('jobs'));
    if (error) log.error(`auto-expire (${label}) failed: ${error.message}`);
    else if (data?.length) {
      log.info(`auto-expired ${data.length} jobs (${label})`);
      expired += data.length;
    }
  }
  return expired;
}

// ── Run log ──────────────────────────────────────────────────────────────────

export type RunKind = 'scrape' | 'status-check' | 'sheet-sync';

export async function startRun(kind: RunKind): Promise<string | null> {
  const { data, error } = await getSupabase()
    .from('ingestion_runs')
    .insert({ kind })
    .select('id')
    .single();
  if (error) {
    // Run logging must never kill the pipeline
    console.warn(`[supabase] could not create ingestion_runs row: ${error.message}`);
    return null;
  }
  return data.id as string;
}

export async function finishRun(
  runId: string | null,
  status: 'success' | 'partial' | 'error',
  stats: Record<string, unknown>,
  errorMessage?: string,
): Promise<void> {
  if (!runId) return;
  const { error } = await getSupabase()
    .from('ingestion_runs')
    .update({ status, stats, error_message: errorMessage ?? null, finished_at: new Date().toISOString() })
    .eq('id', runId);
  if (error) console.warn(`[supabase] could not finalize ingestion_runs row: ${error.message}`);
}
