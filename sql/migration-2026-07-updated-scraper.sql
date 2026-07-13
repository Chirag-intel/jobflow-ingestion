-- ─────────────────────────────────────────────────────────────────────────────
--  Migration: Updated Scraper (role targeting + recruiter enrichment)
--  Run ONCE in Supabase → SQL Editor on the EXISTING jobs table.
--  Idempotent — safe to re-run.
-- ─────────────────────────────────────────────────────────────────────────────

alter table public.jobs add column if not exists recruiter_phone text;
alter table public.jobs add column if not exists recruiter_found boolean not null default false;
alter table public.jobs add column if not exists matched_role    text;

create index if not exists jobs_matched_role_idx    on public.jobs (matched_role);
create index if not exists jobs_recruiter_found_idx on public.jobs (recruiter_found);
