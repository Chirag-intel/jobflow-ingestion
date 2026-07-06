# JobFlow Job Ingestion — Setup

Daily pipeline that scrapes Indian job portals **directly** (no Apify), stores
jobs in Supabase (deduped on `job_url`), expires dead listings, and mirrors the
dataset to a Google Sheet.

Two scraping engines:
- **HTTP** (`fetch` + cheerio) for portals that serve data logged-out —
  currently LinkedIn's guest jobs API.
- **Browser** (Playwright headless Chromium) for portals behind a JS /
  anti-bot challenge — Indeed (Cloudflare), and Naukri/Foundit/Glassdoor
  (Akamai, need a proxy — see §4).

```
scripts/scrape-jobs.ts        portal adapters → normalize → upsert into Supabase
scripts/update-job-status.ts  active jobs → HTTP liveness check → expire dead ones
scripts/sync-google-sheet.ts  Supabase → Active / Expired / Daily Delta tabs
scripts/scheduler.ts          node-cron: runs all three daily at 02:00 IST
lib/portals/*.ts              one adapter per portal (linkedin, naukri, …)
lib/scraper/http.ts           rotating-UA fetch with retries
lib/scraper/browser.ts        shared Playwright Chromium + proxy support
lib/jobNormalizer.ts          heterogeneous portal output → canonical row
lib/supabase.ts               service-role data layer (batch upsert, paging)
lib/googleSheets.ts           service-account Sheets writer
sql/jobs-schema.sql           jobs + ingestion_runs tables, indexes, trigger
```

## 1. Install

```bash
npm install
npx playwright install chromium   # one-time: downloads the headless browser
```

On a Linux VPS also install Chromium's system libraries once:

```bash
npx playwright install-deps chromium
```

Runtime: Node 20+ (uses global `fetch` and `AbortSignal.timeout`).

## 2. Database

Open Supabase Dashboard → SQL Editor and run the whole of
[`sql/jobs-schema.sql`](../sql/jobs-schema.sql). It is idempotent — safe to
re-run. It creates:

- `jobs` — unique on `job_url`, trigram indexes on `job_title` /
  `company_name`, btree on `location`, `posted_date`, `status`, plus an
  `updated_at` trigger.
- `ingestion_runs` — one row per pipeline step run (your ops dashboard).
- RLS enabled with no anon policies — only the service-role key can touch
  the data. There's a commented-out read-only policy for the Next.js app.

## 3. Environment

```bash
cp .env.example .env.local   # or merge into your existing .env.local
```

Fill in (see comments in [.env.example](../.env.example)):

| Variable | Where to get it |
|---|---|
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | Supabase → Project Settings → API. **Service role, not anon.** Use a project separate from the main app. |
| `GOOGLE_SHEET_ID` | The long id in the spreadsheet URL |
| `GOOGLE_SERVICE_ACCOUNT_EMAIL`, `GOOGLE_PRIVATE_KEY` | GCP → service account JSON key (`client_email`, `private_key`) |
| `PROXY_URL` *(optional)* | Residential proxy — required only for Naukri/Foundit/Glassdoor (see §4) |

Google Sheets checklist (the usual failure points):

1. Enable the **Google Sheets API** in the GCP project.
2. **Share the spreadsheet with the service-account email as Editor** —
   forgetting this yields `403 The caller does not have permission`.
3. Paste `private_key` with its `\n` sequences intact, wrapped in quotes.

## 4. Portals — what works, and what needs a proxy

Each portal is a self-contained adapter in [`lib/portals/`](../lib/portals/).
Status below is from live testing (no proxy, from a normal machine):

| Portal | Engine | Default | Notes |
|---|---|---|---|
| **LinkedIn** | HTTP | ✅ on | Guest jobs API. Most reliable; includes descriptions. |
| **Indeed** | browser | ✅ on | Clears Cloudflare with the headless browser. |
| **Naukri** | browser | ⚠️ off | Akamai → **403 without a residential proxy.** |
| **Foundit** | browser | ⚠️ off | Akamai → **403 without a residential proxy.** |
| **Glassdoor** | browser | ⚠️ off | Bot-walled + often login-walled logged-out. |
| IIMJobs / Wellfound / Cutshort | — | — | Not implemented — gate all data behind login. |

**The honest reality of direct scraping:** LinkedIn and Indeed serve useful
data to a clean IP. Naukri, Foundit and Glassdoor sit behind Akamai, which
blocks datacenter and headless traffic with `403 Access Denied` regardless of
how good the browser fingerprint is — the deciding factor is **IP
reputation**, not code. The adapters for them are written and correct; they
just need to run through a residential/ISP proxy.

To enable the proxy-gated portals:

```bash
# in .env.local
PROXY_URL=http://user:pass@residential-proxy.example.com:8000
PORTALS_ENABLED=linkedin,indeed,naukri,foundit
```

`PORTALS_ENABLED` (csv) overrides the defaults; omit it to run just the
default-on portals. The proxy is used by **both** engines. Providers that work
well for Indian portals: Bright Data, Oxylabs, Smartproxy (residential tiers).

To add a new portal, drop a file in `lib/portals/` that implements the
`PortalAdapter` interface (`scrape()` returns raw job objects) and register it
in [`lib/portals/index.ts`](../lib/portals/index.ts). The normalizer maps a
wide set of candidate field names and stores the untouched payload in
`jobs.raw`, so you rarely need custom mapping and can re-map later without
re-scraping.

**On logins:** this system scrapes only logged-out/public surfaces. Automating
a portal login is deliberately not supported — it violates the account
agreement you accept at sign-in, gets accounts banned fast (LinkedIn detects
session automation aggressively), and creates real legal exposure for a
commercial product. Prefer a proxy over an account. Where a portal offers an
official jobs API, feed, or partnership, that's the durable long-term path.

**Ground rules:** most portals' ToS prohibit scraping. The budgets here
(2,500/portal/day, sequential portals, night-time schedule, jittered requests)
keep load polite, but for long-term commercial operation lean on official
channels where they exist and prioritize portals that tolerate aggregation.

## 5. Run manually

```bash
npm run jobs:scrape     # scrape all enabled portals → Supabase
npm run jobs:status     # expire dead listings
npm run jobs:sheets     # sync Google Sheet
npm run jobs:pipeline   # all three, sequentially
npm run jobs:typecheck  # tsc over scripts/ and lib/*.ts
```

First run tip: start small to verify plumbing end-to-end:

```bash
MAX_JOBS_PER_PORTAL=50 SCRAPE_QUERIES="data engineer" npm run jobs:scrape && npm run jobs:sheets
```

## 6. Run daily

See [cron.md](cron.md). TL;DR:

```bash
pm2 start npm --name jobflow-ingestion -- run jobs:scheduler
pm2 save
```

## 7. Google Sheet column mapping

`Active Jobs` and `Expired Jobs` tabs (A→AC), matching the DB columns:

```
A  job_id            H  job_title          O  salary_max          V  recruiter_name
B  source_portal     I  employment_type    P  salary_currency     W  recruiter_email
C  job_url           J  experience_min     Q  posted_date         X  recruiter_linkedin
D  company_name      K  experience_max     R  expiry_date         Y  application_link
E  company_website   L  location           S  job_description*    Z  status
F  industry          M  remote_type        T  skills ("; "-joined) AA last_checked_at
G  company_size      N  salary_min         U  education           AB created_at
                                                                  AC updated_at
```

\* truncated to 2,000 chars in the sheet; full text stays in Supabase.

`Daily Delta` prepends two columns: `delta_date`, `change_type`
(`new` / `expired` / `updated`), then the same columns.

Why Active/Expired are full mirrors (not row-level upserts): tab membership
changes daily — an expiring job must *leave* Active — and the Sheets API has
no keyed delete. The upsert-by-`job_url` guarantee lives in Supabase, which is
the source of truth; the sheet is a view.

## 8. Error handling & retry strategy

- **Scraping**: HTTP fetches rotate UA and retry 3× with backoff on 429/503;
  the browser engine detects Cloudflare/Akamai challenge pages and stops that
  portal cleanly rather than looping. Each query×location search retries twice;
  a failed search is logged into `ingestion_runs.stats` and the portal moves
  on. Portals are isolated — one 403-ing portal never sinks the others.
- **Supabase**: upserts run in batches of 500 with 3× retry per batch; a
  poisoned batch is dropped and counted, never fatal to the run.
- **Status checks**: verdicts are conservative — only 404/410, a known
  "no longer accepting applications" phrase, or a portal-known expired
  redirect marks a job expired. 403/429/999/timeouts are *inconclusive* (job
  stays active); `JOB_MAX_AGE_DAYS` age-expiry is the backstop for portals
  that always block automated checks. If >50% of checks come back
  inconclusive, the run logs a loud warning — your IP is likely blocked.
- **Sheets**: writes retry 5× with backoff on 429/5xx and are chunked with
  ~1s spacing to stay inside the 60 writes/min quota.
- **Pipeline**: each step is error-isolated in the scheduler; a scrape
  failure doesn't stop status checks or the sheet sync. Every step writes an
  `ingestion_runs` row (`success` / `partial` / `error` + stats JSON) — query
  it to monitor health:
  ```sql
  select kind, status, stats->>'totalUpserted' as upserted, started_at
  from ingestion_runs order by started_at desc limit 20;
  ```

## 9. Sizing (2 GB VPS)

Now that browser automation runs **on your VPS** (not Apify), the browser is
the memory driver. Mitigations built in: a **single** shared Chromium for the
whole run, portals scraped **sequentially** (never two contexts at once),
images/fonts/media blocked at the network layer, and the browser closed after
each pipeline. Headless Chromium peaks around 300–500 MB, which fits 2 GB
alongside Node comfortably.

The rest is streamed/paged: upsert batches of 500, sheet chunks of 10,000 rows,
status checks at concurrency 4 with 500 KB body caps. Install Chromium's system
libs once (`npx playwright install-deps chromium`); `pm2`'s default restart
policy handles the occasional crash. If you only run the HTTP portals
(LinkedIn), you don't need the browser at all and memory use is trivial.
