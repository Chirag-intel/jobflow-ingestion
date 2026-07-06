# JobFlow Job Ingestion — Scheduling

The default (and recommended) scheduler is the built-in **node-cron** process;
PM2, crontab, and GitHub Actions alternatives follow.

The pipeline runs the three steps sequentially — scrape → status check →
sheet sync — because each feeds the next and a 2 GB VPS shouldn't run them in
parallel. An overlap guard skips a trigger if the previous run is still going.

## Option A — node-cron under PM2 (recommended for a VPS)

```bash
npm install -g pm2

pm2 start npm --name jobflow-ingestion -- run jobs:scheduler
pm2 save            # survive pm2 restarts
pm2 startup         # survive VPS reboots (prints a command — run it)
```

Configuration (in `.env.local`):

```
PIPELINE_CRON=0 2 * * *     # 02:00 daily
PIPELINE_TZ=Asia/Kolkata    # IST — low-traffic hours for Indian portals
RUN_ON_START=true           # optional: run immediately when the process boots
```

Operations:

```bash
pm2 logs jobflow-ingestion          # tail structured logs
pm2 restart jobflow-ingestion       # after changing .env.local
pm2 monit                           # memory/CPU
```

## Option B — Linux crontab (no long-running process)

Runs each step as a one-shot process; nothing resident between runs.

```cron
# crontab -e  (server clock assumed UTC; 20:30 UTC = 02:00 IST)
30 20 * * * cd /opt/jobflow && /usr/bin/npm run jobs:pipeline >> /var/log/jobflow-ingestion.log 2>&1
```

Add log rotation (`/etc/logrotate.d/jobflow`):

```
/var/log/jobflow-ingestion.log {
  weekly
  rotate 8
  compress
  missingok
  notifempty
}
```

## Option C — PM2 cron restart (one-shot mode)

```bash
pm2 start npm --name jobflow-pipeline --no-autorestart \
  --cron-restart="30 20 * * *" -- run jobs:pipeline
```

(`--cron-restart` uses the server's local timezone.)

## Option D — GitHub Actions (no VPS at all)

`.github/workflows/job-ingestion.yml`:

```yaml
name: Daily job ingestion
on:
  schedule:
    - cron: '30 20 * * *'   # UTC = 02:00 IST
  workflow_dispatch: {}      # manual trigger button

concurrency: job-ingestion  # never two pipelines at once

jobs:
  pipeline:
    runs-on: ubuntu-latest
    timeout-minutes: 180
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 20, cache: npm }
      - run: npm ci
      - run: npx playwright install --with-deps chromium
      - run: npm run jobs:pipeline
        env:
          SUPABASE_URL: ${{ secrets.SUPABASE_URL }}
          SUPABASE_SERVICE_ROLE_KEY: ${{ secrets.SUPABASE_SERVICE_ROLE_KEY }}
          GOOGLE_SHEET_ID: ${{ secrets.GOOGLE_SHEET_ID }}
          GOOGLE_SERVICE_ACCOUNT_EMAIL: ${{ secrets.GOOGLE_SERVICE_ACCOUNT_EMAIL }}
          GOOGLE_PRIVATE_KEY: ${{ secrets.GOOGLE_PRIVATE_KEY }}
          # PROXY_URL: ${{ secrets.PROXY_URL }}   # needed for Naukri/Foundit
```

Caveats: scheduled Actions can start up to ~15 min late, and **all** outbound
requests come from GitHub's IP ranges — which the portals block far more
aggressively than a clean VPS or residential IP. Expect LinkedIn/Indeed to
degrade here and the Akamai portals to fail outright without a `PROXY_URL`.
For reliable scraping, a small VPS (ideally + residential proxy) beats Actions;
Actions is fine if you only need the LinkedIn HTTP portal.

## Timing the steps

If you split steps across separate cron entries instead of using
`jobs:pipeline`, keep this order and spacing:

| Step | Suggested IST time | Why |
|---|---|---|
| `jobs:scrape` | 02:00 | portal low-traffic window |
| `jobs:status` | 04:30 | after scrape settles; checks yesterday's stock |
| `jobs:sheets` | 05:30 | mirrors the final post-check state before the workday |

## Monitoring

Every step writes an `ingestion_runs` row. A day with no `success` rows is
your alert condition:

```sql
select kind, status, started_at, finished_at, error_message
from ingestion_runs
where started_at > now() - interval '2 days'
order by started_at desc;
```
