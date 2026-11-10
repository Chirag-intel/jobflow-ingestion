-- ─────────────────────────────────────────────────────────────────────────────
--  Add last_seen_at: the last time the SCRAPE re-discovered this job.
--
--  Why this exists
--  ───────────────
--  A backstop for jobs the HTTP status checker cannot resolve. The checker is
--  the primary mechanism. Absence alone is weak evidence: 40% of sampled jobs
--  unseen for 14 days were still open.
--
--  updated_at cannot stand in for this. It is trigger-maintained on EVERY
--  update, including the status checker's own writes, so it says "a row
--  changed", not "the scrape still sees this job advertised".
--
--  last_seen_at is written only by upsertJobs(), i.e. only when a portal
--  actually returned the job in search results.
--
--  Safety
--  ──────
--  Defaulting to now() means every existing row starts fresh, so applying this
--  migration expires nothing. Absence only accumulates from today forward.
--  The window must exceed the scrape's full rotation cycle, or jobs expire
--  merely for not having been looked for: see STATUS_UNSEEN_EXPIRY_DAYS,
--  default 30. expireUnseen() also requires last_checked_at to be stale, so it
--  cannot overrule a recent 'live' verdict.
-- ─────────────────────────────────────────────────────────────────────────────

alter table public.jobs
  add column if not exists last_seen_at timestamptz not null default now();

-- The absence sweep filters on status + last_seen_at every run.
create index if not exists jobs_last_seen_at_idx
  on public.jobs (status, last_seen_at);

comment on column public.jobs.last_seen_at is
  'Last time the scrape found this job in a portal''s search results. Written '
  'only by upsertJobs. Drives absence-based expiry; do NOT bump it from the '
  'status checker or anywhere else, or the signal is destroyed.';
