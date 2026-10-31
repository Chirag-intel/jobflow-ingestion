-- ─────────────────────────────────────────────────────────────────────────────
--  JobFlow – Job Ingestion Schema
--  Run this in Supabase Dashboard → SQL Editor (once).
--
--  Design notes:
--   • job_url is the natural dedup key (UNIQUE). The scraper canonicalises
--     URLs (strips utm_* / tracking params) before insert, so the same job
--     seen twice never duplicates — PostgREST upsert with
--     on_conflict=job_url merges instead of inserting.
--   • status lifecycle: active → expired (URL dead / "no longer accepting")
--                       active → removed (manually pulled / hard-deleted upstream)
--     Re-seeing a job in a scrape flips it back to active (it's live again).
--   • updated_at is maintained by trigger so the Google-Sheets "Daily Delta"
--     tab can be driven off it reliably.
--   • RLS is enabled with NO anon policies: only the service-role key
--     (which bypasses RLS) can read/write. The Next.js app can be granted
--     read access later with an explicit SELECT policy.
-- ─────────────────────────────────────────────────────────────────────────────

create extension if not exists pg_trgm;

create table if not exists public.jobs (
  id                 uuid primary key default gen_random_uuid(),

  -- identity
  job_id             text,                      -- portal-native id, if exposed
  source_portal      text not null,             -- 'naukri' | 'indeed' | 'linkedin' | ...
  job_url            text not null,             -- canonicalised; dedup key

  -- company
  company_name       text,
  company_website    text,
  industry           text,
  company_size       text,

  -- role
  job_title          text,
  employment_type    text,                      -- full-time | part-time | contract | internship
  experience_min     numeric(4,1),              -- years
  experience_max     numeric(4,1),
  location           text,
  remote_type        text default 'unknown',    -- onsite | remote | hybrid | unknown

  -- compensation
  salary_min         numeric(14,2),
  salary_max         numeric(14,2),
  salary_currency    text,

  -- dates
  posted_date        date,
  expiry_date        date,

  -- content
  job_description    text,
  skills             jsonb not null default '[]'::jsonb,
  education          text,

  -- recruiter / application
  recruiter_name     text,
  recruiter_email    text,
  recruiter_phone    text,
  recruiter_linkedin text,
  recruiter_found    boolean not null default false,
  application_link   text,

  -- targeting
  matched_role       text,                      -- canonical target role (roleFilter.ts)

  -- cross-portal duplicate resolution (same job via LinkedIn + a career page)
  dedupe_fingerprint text,                      -- normalized company+title+city
  duplicate_of       uuid references public.jobs(id),  -- set on non-canonical rows

  -- lifecycle
  status             text not null default 'active'
                       check (status in ('active', 'expired', 'removed')),
  last_checked_at    timestamptz default now(),
  -- Last time the SCRAPE re-found this job in search results. Written only by
  -- upsertJobs — never by the status checker — so absence of a bump is real
  -- evidence the posting is gone. See sql/2026-10-31-last-seen-at.sql.
  last_seen_at       timestamptz not null default now(),

  -- provenance
  raw                jsonb,                     -- original actor output, for debugging/re-mapping

  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),

  constraint jobs_job_url_key unique (job_url)
);

-- Search / filter indexes
create index if not exists jobs_job_title_trgm_idx    on public.jobs using gin (job_title gin_trgm_ops);
create index if not exists jobs_company_name_trgm_idx on public.jobs using gin (company_name gin_trgm_ops);
create index if not exists jobs_location_idx          on public.jobs (lower(location));
create index if not exists jobs_posted_date_idx       on public.jobs (posted_date desc);
create index if not exists jobs_status_idx            on public.jobs (status);
create index if not exists jobs_source_portal_idx     on public.jobs (source_portal);
-- Drives the daily status checker: "oldest-checked active jobs first"
create index if not exists jobs_status_checked_idx    on public.jobs (status, last_checked_at asc);
-- Drives the Daily Delta sheet tab
create index if not exists jobs_updated_at_idx        on public.jobs (updated_at desc);
create index if not exists jobs_last_seen_at_idx      on public.jobs (status, last_seen_at);
-- Drives the Updated Jobs / Summary tabs (filter + group by role, recruiter)
create index if not exists jobs_matched_role_idx      on public.jobs (matched_role);
create index if not exists jobs_recruiter_found_idx   on public.jobs (recruiter_found);
-- Drives the cross-portal duplicate reconciliation pass (lib/supabase.ts)
create index if not exists jobs_dedupe_fingerprint_idx on public.jobs (dedupe_fingerprint);
create index if not exists jobs_duplicate_of_idx      on public.jobs (duplicate_of);

-- Keep updated_at honest on every UPDATE
create or replace function public.set_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists jobs_set_updated_at on public.jobs;
create trigger jobs_set_updated_at
  before update on public.jobs
  for each row execute function public.set_updated_at();

-- ─────────────────────────────────────────────────────────────────────────────
--  Pipeline run log — one row per scrape / status-check / sheet-sync run.
-- ─────────────────────────────────────────────────────────────────────────────
create table if not exists public.ingestion_runs (
  id             uuid primary key default gen_random_uuid(),
  kind           text not null check (kind in ('scrape', 'status-check', 'sheet-sync')),
  status         text not null default 'running' check (status in ('running', 'success', 'partial', 'error')),
  stats          jsonb not null default '{}'::jsonb,   -- per-portal counts, timings, errors
  error_message  text,
  started_at     timestamptz not null default now(),
  finished_at    timestamptz
);

create index if not exists ingestion_runs_kind_started_idx
  on public.ingestion_runs (kind, started_at desc);

-- ─────────────────────────────────────────────────────────────────────────────
--  Lock everything down: service-role bypasses RLS, anon gets nothing.
-- ─────────────────────────────────────────────────────────────────────────────
alter table public.jobs           enable row level security;
alter table public.ingestion_runs enable row level security;

-- Optional: let the Next.js app (anon key) READ active jobs only.
-- Uncomment when the dashboard needs direct access:
-- create policy jobs_read_active on public.jobs
--   for select to anon using (status = 'active');
