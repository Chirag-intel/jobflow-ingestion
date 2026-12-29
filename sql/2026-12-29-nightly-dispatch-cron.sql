-- Nightly pipeline start from Supabase pg_cron (29 Dec 2026)
--
-- GitHub's own cron is best-effort: on 28-29 Dec it started every nightly
-- trigger 7-10 hours late and the sheet missed 07:00 IST. pg_cron fires on
-- time, so it now starts the run by calling GitHub's "Run workflow" API.
-- The GitHub schedules in .github/workflows/job-ingestion.yml stay as backups.
--
-- Both jobs dispatch with gated=true, so the workflow first checks whether
-- tonight's run already finished (scripts/should-run.ts):
--   nothing done yet       -> full pipeline
--   only the sheet failed  -> sheet sync only (~3 min)
--   already done           -> exits in under a minute
--
-- Times are UTC (Supabase pg_cron runs in UTC):
--   16:30 UTC = 22:00 IST  nightly run (~3-3.5h, done ~01:30 IST)
--   21:00 UTC = 02:30 IST  retry if anything is still missing
--
-- BEFORE RUNNING: create a GitHub fine-grained personal access token
--   GitHub > Settings > Developer settings > Fine-grained tokens > Generate
--   Repository access: Only select repositories > jobflow-ingestion
--   Permissions: Repository > Actions: Read and write (nothing else)
--   Expiration: up to 1 year; note the date, the nightly start stops when it
--   expires (the GitHub schedules would still run, late).
-- Paste it in place of PASTE_TOKEN_HERE in step 2. Run each step in the
-- Supabase SQL editor.

-- 1. Extensions (already enabled on most Supabase projects; harmless if so).
create extension if not exists pg_cron;
create extension if not exists pg_net;

-- 2. Store the token in Vault (encrypted at rest). Run once.
--    To replace it later: select vault.update_secret(
--      (select id from vault.secrets where name = 'github_dispatch_token'),
--      'NEW_TOKEN');
select vault.create_secret(
  'PASTE_TOKEN_HERE',
  'github_dispatch_token',
  'Fine-grained PAT, jobflow-ingestion only, Actions read/write. Used by pg_cron to start the nightly workflow.'
);

-- 3. A function that dispatches the workflow, so the cron jobs stay one line.
create or replace function public.dispatch_jobflow_nightly()
returns bigint
language sql
security definer
set search_path = public, extensions
as $$
  select net.http_post(
    url := 'https://api.github.com/repos/Chirag-intel/jobflow-ingestion/actions/workflows/job-ingestion.yml/dispatches',
    headers := jsonb_build_object(
      'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'github_dispatch_token'),
      'Accept', 'application/vnd.github+json',
      'X-GitHub-Api-Version', '2022-11-28',
      'User-Agent', 'jobflow-nightly-cron',
      'Content-Type', 'application/json'
    ),
    body := jsonb_build_object(
      'ref', 'main',
      'inputs', jsonb_build_object('mode', 'full', 'gated', 'true')
    ),
    timeout_milliseconds := 15000
  );
$$;

-- Only the cron jobs (run as postgres) should call it.
revoke all on function public.dispatch_jobflow_nightly() from public, anon, authenticated;

-- 4. Schedule it. Re-running cron.schedule with the same name updates the job.
select cron.schedule('jobflow-nightly-run',   '30 16 * * *', 'select public.dispatch_jobflow_nightly()');
select cron.schedule('jobflow-nightly-retry', '0 21 * * *',  'select public.dispatch_jobflow_nightly()');

-- 5. Check it.
--    The two jobs:
--      select jobname, schedule, active from cron.job where jobname like 'jobflow-%';
--    Fire one dispatch right now to test the token (starts the workflow; it
--    skips itself if tonight's run is already done):
--      select public.dispatch_jobflow_nightly();
--    GitHub's answer a few seconds later (204 = accepted; 401/403/404 = token
--    or permission problem, the body says which):
--      select id, status_code, content::text, created
--      from net._http_response order by created desc limit 5;
--    Past cron runs:
--      select jobname, status, return_message, start_time
--      from cron.job_run_details d join cron.job j using (jobid)
--      where jobname like 'jobflow-%' order by start_time desc limit 10;

-- To turn it off:
--   select cron.unschedule('jobflow-nightly-run');
--   select cron.unschedule('jobflow-nightly-retry');
