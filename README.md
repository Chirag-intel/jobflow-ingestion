# JobFlow Ingestion

Standalone daily job-ingestion pipeline — **fully separate from the JobFlow
Next.js app and its Vercel/Supabase deployment**. Nothing here is imported by
the app, and it should be pointed at its **own** Supabase project (a free-tier
project is plenty to start).

Scrapes portals **directly** (no Apify), keeps only **target roles** (SDE2, PM,
Data Scientist, Engineering Manager, Business Analyst, UI/UX, Sales, and the
full AI/ML family), enriches recruiter info where available, and writes three
"Updated" tabs to Google Sheets.

```
LinkedIn (HTTP) ─────┐
Greenhouse (HTTP) ───┤
Lever (HTTP) ────────┤
Ashby (HTTP) ────────┤  role filter    ┌─► Supabase (jobs, deduped on job_url
Workday (HTTP) ──────┼─► + recruiter ──┤    + cross-portal fingerprint dedup)
Oracle Cloud (HTTP) ─┘   enrichment    └─► Google Sheet:
                                            • Updated Jobs
Indeed/Naukri/Foundit (browser,             • Updated Recruiters
  proxy-only, off by default)               • Updated Summary
```

Default portals are all HTTP (reliable from any IP incl. GitHub Actions).
LinkedIn is the volume driver; the ATS APIs (Greenhouse/Lever/Ashby) cover
company career pages + AI/YC startups; Workday and Oracle Cloud cover ~125
Fortune 500 / India Top 250 companies whose career pages run on those
platforms (Oracle Cloud tenants especially — some, like JPMorgan, have
7,000+ open reqs) — see [docs/career-pages.md](docs/career-pages.md). The
same job appearing via two portals (e.g. LinkedIn + a company's own career
page) is caught by a post-scrape fingerprint reconciliation pass, not just
`job_url` uniqueness —
freshest `posted_date` wins as canonical. Browser portals need a residential
`PROXY_URL` — see docs/setup.md §4. Role set: `lib/roleFilter.ts`. ATS company
boards: `lib/portals/atsBoards.ts`.

## Quick start

```bash
npm install
npx playwright install chromium   # one-time browser download
cp .env.example .env.local        # fill in keys — see docs/setup.md
# run sql/jobs-schema.sql in the (new) Supabase project's SQL editor

# small trial run (LinkedIn + Indeed, no proxy needed):
MAX_JOBS_PER_PORTAL=50 SCRAPE_QUERIES="data engineer" npm run jobs:scrape
npm run jobs:sheets
```

## Daily scheduling

```bash
npm run jobs:scheduler            # foreground (e.g. VS Code terminal)
```

For unattended operation use PM2 / crontab / GitHub Actions — see
[docs/cron.md](docs/cron.md). **Note for laptop use:** the scheduler only
fires while the machine is awake and the process is running. On a Mac, either
keep it awake (`caffeinate -is npm run jobs:scheduler`) or use the GitHub
Actions workflow in docs/cron.md, which needs no computer running at all.

## No-infra alternative: Google Apps Script

[apps-script/](apps-script/) contains a self-contained Apps Script version
that runs *inside* the Google Sheet itself (sheet = database, no Supabase, no
Node, no server) on daily time-driven triggers. Good for ~1–2k jobs/day;
graduate to the Node pipeline when you outgrow it. See
[apps-script/README.md](apps-script/README.md).

## Docs

- [docs/setup.md](docs/setup.md) — install, Supabase schema, Google service
  account, portal/actor configuration, error-handling strategy, sheet columns
- [docs/cron.md](docs/cron.md) — PM2 / crontab / GitHub Actions scheduling

## Commands

| Command | What it does |
|---|---|
| `npm run jobs:scrape` | scrape enabled portals → Supabase |
| `npm run jobs:status` | expire dead listings |
| `npm run jobs:sheets` | sync the Google Sheet |
| `npm run jobs:pipeline` | all three, sequentially |
| `npm run jobs:scheduler` | daily pipeline at 02:00 IST (node-cron) |
| `npm run jobs:proxy-check` | verify `PROXY_URL` works + which portals it unblocks |
| `npm run jobs:typecheck` | TypeScript check |
