-- ─────────────────────────────────────────────────────────────────────────────
--  Add last_seen_at: the last time the SCRAPE re-discovered this job.
--
--  Why this exists
--  ───────────────
--  Status checking by HTTP cannot work at this pool's size. LinkedIn's guest
--  API — the only LinkedIn endpoint reachable from CI — hard-rate-limits after
--  roughly 50-100 requests: measured live, a first burst of 40 got 21 through
--  and the very next burst got 0 of 40. The pool is ~15,000 active jobs. So a
--  per-job HTTP check can verify well under 1% of it per night, and after the
--  nightly scrape has already spent the quota, close to 0%. Run stats showed
--  exactly that: 345 blocked / 3 live / 376 checked out of 5,000, every night.
--
--  updated_at cannot stand in for this. It is trigger-maintained on EVERY
--  update, including the status checker's own writes, so it says "a row
--  changed", not "the scrape still sees this job advertised".
--
--  last_seen_at is written only by upsertJobs(), i.e. only when a portal
--  actually returned the job in search results. A job the scrape stops
--  returning has almost certainly been taken down, and that costs zero extra
--  HTTP requests to observe.
--
--  Safety
--  ──────
--  Defaulting to now() means every existing row starts fresh, so applying this
--  migration expires nothing. Absence only accumulates from today forward.
--  The window must exceed the scrape's full rotation cycle (queries x cities
--  take several nights to come round) or jobs would be expired merely for not
--  having been looked for — see STATUS_UNSEEN_EXPIRY_DAYS, default 14.
--  Expiry is self-healing regardless: upsertJobs flips status back to
--  'active' whenever a job is seen again.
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
