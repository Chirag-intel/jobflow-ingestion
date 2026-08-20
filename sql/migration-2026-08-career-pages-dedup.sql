-- ─────────────────────────────────────────────────────────────────────────────
--  Migration: Career-page portals + cross-portal duplicate resolution
--  Run ONCE in Supabase → SQL Editor on the EXISTING jobs table.
--  Idempotent — safe to re-run.
--
--  dedupe_fingerprint — normalized company+title+city, computed for every job
--    at scrape time (lib/jobNormalizer.ts). Lets us find the SAME job posted
--    on two different portals with two different job_urls (e.g. LinkedIn and
--    a company's own Workday page), which the job_url UNIQUE constraint alone
--    cannot catch.
--  duplicate_of — set on the non-canonical row(s) of a fingerprint match,
--    pointing at the row we keep as canonical (freshest posted_date wins).
--    Duplicate rows are NOT deleted — status/data stay intact for audit — they
--    are simply excluded from the Google Sheet / active-job views.
-- ─────────────────────────────────────────────────────────────────────────────

alter table public.jobs add column if not exists dedupe_fingerprint text;
alter table public.jobs add column if not exists duplicate_of uuid references public.jobs(id);

create index if not exists jobs_dedupe_fingerprint_idx on public.jobs (dedupe_fingerprint);
create index if not exists jobs_duplicate_of_idx on public.jobs (duplicate_of);
