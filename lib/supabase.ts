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
 * fields and bumps last_checked_at; created_at is never sent so the original
 * insert time survives updates.
 *
 * Status comes from the job, except for status_unverified rows, which keep the
 * status already stored. LinkedIn search returns closed jobs, so treating a
 * search hit as "open" undid the status checker's work every night, just
 * before the sheet sync. ATS boards list only open roles, so their rows still
 * reactivate here.
 *
 * Also stamps last_seen_at. This is the ONLY place that may write it: it
 * means "a portal returned this job in search results just now", which is
 * what absence-based expiry reads. Bumping it anywhere else — notably from
 * the status checker — would make every job look permanently alive.
 */
export async function upsertJobs(jobs: NormalizedJob[], log: Logger): Promise<{ upserted: number; failed: number }> {
  const sb = getSupabase();
  let upserted = 0;
  let failed = 0;
  const seenAt = new Date().toISOString();
  let writeLastSeen = true;

  // Look up what we already hold for rows whose open/closed state is unknown.
  const existing = new Map<string, string>();
  const unknown = new Set<string>();
  for (const urls of chunk(jobs.filter((j) => j.status_unverified).map((j) => j.job_url), 100)) {
    const { data, error } = await sb.from('jobs').select('job_url,status').in('job_url', urls);
    if (error) {
      // Without the stored status a write could reactivate a closed job.
      log.error(`status lookup failed, skipping ${urls.length} jobs: ${error.message}`);
      urls.forEach((u) => unknown.add(u));
      failed += urls.length;
    } else {
      for (const row of data ?? []) existing.set(row.job_url, row.status);
    }
  }

  const rows = jobs.filter((j) => !unknown.has(j.job_url)).map(({ status_unverified, ...job }) => ({
    ...job,
    status: status_unverified ? (existing.get(job.job_url) ?? job.status) : job.status,
    last_seen_at: seenAt,
  }));

  for (const batch of chunk(rows, UPSERT_BATCH)) {
    try {
      await retry(async () => {
        const payload = writeLastSeen ? batch : batch.map(({ last_seen_at, ...row }) => row);
        const { error } = await sb.from('jobs').upsert(payload, {
          onConflict: 'job_url',
          ignoreDuplicates: false,
        });
        if (error && writeLastSeen && /last_seen_at/.test(error.message)) {
          // Migration not applied. Losing this signal is better than the job.
          writeLastSeen = false;
          log.error('last_seen_at column missing: run sql/2026-10-31-last-seen-at.sql. Upserting without it.');
        }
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

/**
 * Page through jobs matching a filter. Applies `build` to each query page.
 *
 * IMPORTANT: every caller's `.order(...)` MUST end with a tiebreak on a
 * unique column (`.order('id', { ascending: true })`) after any other sort
 * key. Without it, ties on the primary sort column — which are common here
 * (e.g. many rows share the exact same `last_checked_at` or `posted_date`
 * after a batch update) — mean Postgres/PostgREST doesn't guarantee the same
 * row ordering across the separate offset-based `.range()` requests this
 * function issues, so rows can be silently skipped OR duplicated between
 * pages. Confirmed in production: a job matching every filter of a full
 * active-jobs sweep was missed entirely by one such unordered pagination
 * (`reconcileDuplicates` had no `.order()` at all) — this is not a
 * theoretical concern.
 */
async function fetchAllPages<T>(
  build: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>,
  maxRows = Infinity,
): Promise<T[]> {
  const rows: T[] = [];
  for (let from = 0; rows.length < maxRows; from += PAGE) {
    // Retried: one slow page (a statement timeout under load, as on 8 Nov)
    // otherwise fails the whole sheet sync and leaves the sheet a day stale.
    const { data, error } = await retry(async () => {
      const res = await build(from, from + PAGE - 1);
      if (res.error && /statement timeout|timed out|fetch failed/i.test(res.error.message)) {
        throw new Error(res.error.message);
      }
      return res;
    }, { attempts: 3, baseMs: 5_000, label: `jobs page ${from}` });
    if (error) throw new Error(`Supabase fetch failed: ${error.message}`);
    if (!data || data.length === 0) break;
    rows.push(...data);
    if (data.length < PAGE) break;
  }
  return rows.slice(0, maxRows);
}

/** Active jobs least-recently-checked first — the status checker's work queue. */
export async function fetchActiveJobsForCheck(
  staleHours: number, maxRows: number, skipPortals: string[] = [],
): Promise<DbJob[]> {
  const sb = getSupabase();
  const cutoff = new Date(Date.now() - staleHours * 3_600_000).toISOString();
  const skip = skipPortals.filter((p) => /^[a-z0-9_-]+$/.test(p));
  return fetchAllPages<DbJob>(
    (from, to) => {
      let q = sb.from('jobs')
        .select('*')
        .eq('status', 'active');
      if (skip.length) q = q.not('source_portal', 'in', `(${skip.join(',')})`);
      return q
      .or(`last_checked_at.is.null,last_checked_at.lt.${cutoff}`)
      .order('last_checked_at', { ascending: true, nullsFirst: true })
      .order('id', { ascending: true })   // stable tiebreak — see fetchAllPages doc comment
      .range(from, to);
    },
    maxRows,
  );
}

export async function fetchJobsByStatus(status: DbJob['status'], sinceUpdatedIso?: string): Promise<DbJob[]> {
  const sb = getSupabase();
  return fetchAllPages<DbJob>((from, to) => {
    let q = sb.from('jobs').select('*').eq('status', status);
    if (sinceUpdatedIso) q = q.gte('updated_at', sinceUpdatedIso);
    return q.order('posted_date', { ascending: false, nullsFirst: false })
      .order('id', { ascending: true })   // stable tiebreak — see fetchAllPages doc comment
      .range(from, to);
  });
}

/**
 * Like fetchAllPages, but pages by primary key ("id > last id seen") instead
 * of OFFSET. With OFFSET, page N makes Postgres sort the whole filtered set
 * and walk past N*1000 rows, so the last pages of a ~35k-row sweep are the
 * slowest — on 25 Dec 2026, right after a heavy scrape, they hit Supabase's
 * statement timeout three retries in a row and failed the sheet sync. Keyset
 * pages walk the primary-key index from where the previous page stopped, so
 * every page costs the same. Rows come back in id order: callers sort.
 *
 * `build()` must apply the filters only; ordering, the id cursor and
 * the page limit are added here.
 */
async function fetchAllByIdKeyset<T extends { id: string }>(
  build: () => any,  // a PostgREST filter builder on `jobs` (filters only)
): Promise<T[]> {
  const rows: T[] = [];
  type Page = { data: T[] | null; error: { message: string } | null };
  let after: string | null = null;
  for (;;) {
    const cursor: string | null = after;
    const { data, error }: Page = await retry(async (): Promise<Page> => {
      let q = build();
      if (cursor) q = q.gt('id', cursor);
      const res = await q.order('id', { ascending: true }).limit(PAGE);
      if (res.error && /statement timeout|timed out|fetch failed/i.test(res.error.message)) {
        throw new Error(res.error.message);
      }
      return res as Page;
    }, { attempts: 4, baseMs: 10_000, label: `jobs keyset page after ${cursor ?? 'start'}` });
    if (error) throw new Error(`Supabase fetch failed: ${error.message}`);
    if (!data || data.length === 0) break;
    rows.push(...data);
    if (data.length < PAGE) break;
    after = data[data.length - 1].id;
  }
  return rows;
}

/** Newest first; missing/unparseable dates last. */
function byDateDesc(a: string | null | undefined, b: string | null | undefined): number {
  const ta = a ? Date.parse(a) : NaN;
  const tb = b ? Date.parse(b) : NaN;
  const va = Number.isNaN(ta) ? -Infinity : ta;
  const vb = Number.isNaN(tb) ? -Infinity : tb;
  return va === vb ? 0 : vb > va ? 1 : -1;
}

const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * On-target jobs (matched_role set) — the Updated Scraper's output. Includes
 * ACTIVE jobs plus jobs EXPIRED within `expiredWindowDays` so the sheet keeps
 * the active/expired distinction (like the legacy tabs). Excludes legacy rows
 * (matched_role null). Active first, then by recency.
 *
 * Fetched by keyset (see fetchAllByIdKeyset) and sorted here, in the order
 * the SQL used to apply: active by recruiter_found, posted_date desc (nulls
 * last), id; expired by updated_at desc, id.
 *
 * `columns` limits what is fetched (the rows are then partial DbJobs). It
 * must include id, status, recruiter_found, posted_date and updated_at, which
 * the sort uses; those are added if missing.
 */
export async function fetchTargetedJobs(expiredWindowDays = 30, columns?: readonly string[]): Promise<DbJob[]> {
  const sb = getSupabase();
  const expiredSince = new Date(Date.now() - expiredWindowDays * 86_400_000).toISOString();
  const select = columns
    ? [...new Set([...columns, 'id', 'status', 'recruiter_found', 'posted_date', 'updated_at'])].join(',')
    : '*';

  const active = await fetchAllByIdKeyset<DbJob>(() => sb.from('jobs')
    .select(select)
    .eq('status', 'active')
    .not('matched_role', 'is', null)
    .is('duplicate_of', null));   // hide cross-portal duplicates (reconcileDuplicates)
  active.sort((a, b) =>
    Number(Boolean(b.recruiter_found)) - Number(Boolean(a.recruiter_found))
    || byDateDesc(a.posted_date, b.posted_date)
    || byId(a, b));

  const expired = await fetchAllByIdKeyset<DbJob>(() => sb.from('jobs')
    .select(select)
    .eq('status', 'expired')
    .not('matched_role', 'is', null)
    .is('duplicate_of', null)
    .gte('updated_at', expiredSince));
  expired.sort((a, b) => byDateDesc(a.updated_at, b.updated_at) || byId(a, b));

  return [...active, ...expired];
}

// ── Cross-portal duplicate reconciliation ────────────────────────────────────
//  job_url uniqueness (upsertJobs) only catches the SAME url twice. This pass
//  additionally catches the SAME job posted on two different portals with two
//  different urls (e.g. LinkedIn + a company's own career page), using the
//  dedupe_fingerprint every job is normalized with. Runs after all portals
//  have upserted for a run — see scripts/scrape-jobs.ts.

interface FingerprintRow {
  id: string;
  dedupe_fingerprint: string | null;
  posted_date: string | null;
  duplicate_of: string | null;
  source_portal: string;
}

/** company|title portions non-empty — a blank fingerprint is too weak a signal to merge on. */
function isMergeableFingerprint(fp: string | null): fp is string {
  if (!fp) return false;
  const [company, title] = fp.split('|');
  return Boolean(company && title);
}

/**
 * Freshest posted_date wins as canonical. Ties prefer whichever row is
 * ALREADY canonical (keeps the choice stable day-to-day instead of flapping
 * between two same-dated postings), then the lowest id as a final, fully
 * deterministic tiebreak.
 */
function pickCanonical(rows: FingerprintRow[]): FingerprintRow {
  return [...rows].sort((a, b) => {
    const ad = a.posted_date ?? '';
    const bd = b.posted_date ?? '';
    if (ad !== bd) return ad > bd ? -1 : 1;
    const aCanon = a.duplicate_of === null ? 0 : 1;
    const bCanon = b.duplicate_of === null ? 0 : 1;
    if (aCanon !== bCanon) return aCanon - bCanon;
    return a.id < b.id ? -1 : 1;
  })[0];
}

export interface ReconcileStats {
  groupsWithDuplicates: number;
  markedDuplicate: number;
  promotedToCanonical: number;
}

export async function reconcileDuplicates(log: Logger): Promise<ReconcileStats> {
  const sb = getSupabase();
  const rows = await fetchAllPages<FingerprintRow>(
    (from, to) => sb.from('jobs')
      .select('id,dedupe_fingerprint,posted_date,duplicate_of,source_portal')
      .eq('status', 'active')
      .not('dedupe_fingerprint', 'is', null)
      .order('id', { ascending: true })   // stable tiebreak — see fetchAllPages doc comment
      .range(from, to),
  );

  const byFingerprint = new Map<string, FingerprintRow[]>();
  for (const r of rows) {
    if (!isMergeableFingerprint(r.dedupe_fingerprint)) continue;
    const list = byFingerprint.get(r.dedupe_fingerprint) ?? [];
    list.push(r);
    byFingerprint.set(r.dedupe_fingerprint, list);
  }

  const setDuplicate = new Map<string, string[]>();   // canonicalId -> [duplicateIds]
  const clearToCanonical: string[] = [];               // rows to promote (duplicate_of -> null)
  let groupsWithDuplicates = 0;

  for (const group of byFingerprint.values()) {
    if (group.length < 2) continue;
    groupsWithDuplicates++;
    const canonical = pickCanonical(group);
    if (canonical.duplicate_of !== null) clearToCanonical.push(canonical.id);
    const dupIds = group.filter((r) => r.id !== canonical.id && r.duplicate_of !== canonical.id).map((r) => r.id);
    if (dupIds.length) setDuplicate.set(canonical.id, dupIds);
  }

  let markedDuplicate = 0;
  for (const [canonicalId, dupIds] of setDuplicate) {
    for (const idBatch of chunk(dupIds, 200)) {
      await retry(async () => {
        const { error } = await sb.from('jobs').update({ duplicate_of: canonicalId }).in('id', idBatch);
        if (error) throw new Error(error.message);
      }, { attempts: 3, label: 'mark duplicates batch', log });
      markedDuplicate += idBatch.length;
    }
  }

  let promotedToCanonical = 0;
  for (const idBatch of chunk(clearToCanonical, 200)) {
    await retry(async () => {
      const { error } = await sb.from('jobs').update({ duplicate_of: null }).in('id', idBatch);
      if (error) throw new Error(error.message);
    }, { attempts: 3, label: 'promote canonical batch', log });
    promotedToCanonical += idBatch.length;
  }

  return { groupsWithDuplicates, markedDuplicate, promotedToCanonical };
}

/** Jobs created or touched since `sinceIso` — feeds the Daily Delta tab. */
export async function fetchDelta(sinceIso: string): Promise<DbJob[]> {
  const sb = getSupabase();
  return fetchAllPages<DbJob>(
    (from, to) => sb.from('jobs')
      .select('*')
      .gte('updated_at', sinceIso)
      .order('updated_at', { ascending: false })
      .order('id', { ascending: true })   // stable tiebreak — see fetchAllPages doc comment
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

/**
 * Absence-based expiry: anything the scrape has not re-found for `days` is
 * treated as taken down. SQL-only — no HTTP, so it scales to the whole pool
 * regardless of portal rate limits, which is exactly what per-job checking
 * cannot do (LinkedIn's guest API blocks after ~50-100 requests a run).
 *
 * `days` MUST exceed the scrape's full rotation cycle. Queries x cities take
 * several nights to come round, so a job in a city not searched last night is
 * "not looked for", not "gone". Too small a window expires live jobs en
 * masse. Mitigated further by upsertJobs flipping status back to 'active' the
 * moment a job is seen again, so a wrong expiry self-corrects on the next
 * run that covers it.
 */
export async function expireUnseen(days: number, log: Logger): Promise<number> {
  const sb = getSupabase();
  const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
  const { data, error } = await sb.from('jobs')
    .update({ status: 'expired', last_checked_at: new Date().toISOString() })
    .eq('status', 'active')
    .is('duplicate_of', null)
    .lt('last_seen_at', cutoff)
    // Both signals must be stale. A job the HTTP checker recently confirmed
    // LIVE must not be expired just because the scrape's rotation has not
    // come back round to its query/city — the checker is the stronger
    // evidence and this tier is only a backstop for jobs it cannot reach.
    .lt('last_checked_at', cutoff)
    .select('id');
  if (error) {
    // A missing column means the migration has not been applied yet; say so
    // loudly rather than silently losing the only expiry tier that scales.
    log.error(`absence-expiry failed: ${error.message}` +
      (/last_seen_at/.test(error.message)
        ? ' — run sql/2026-10-31-last-seen-at.sql against the database'
        : ''));
    return 0;
  }
  if (data?.length) log.info(`expired ${data.length} jobs not seen by any scrape in ${days} days`);
  return data?.length ?? 0;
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
