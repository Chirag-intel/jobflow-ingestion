# JobFlow Ingestion — Apps Script edition

Runs the pipeline **inside a Google Sheet** on daily triggers. The sheet is the
database — no Apify, no Supabase, no Node, no server, no machine that has to
stay on. The quickest way to get live data flowing today.

**Scope: LinkedIn only.** Apps Script's `UrlFetchApp` does plain HTTP and can't
run a headless browser, so it can scrape LinkedIn's logged-out guest jobs API
(pure HTML) but not the browser/anti-bot portals. For Indeed (Cloudflare) and
Naukri/Foundit (Akamai), use the Node + Playwright pipeline in the parent
folder — its sheet layout is compatible with this one.

## Install (3 minutes)

1. Create (or open) the Google Sheet you want the jobs in.
2. **Extensions → Apps Script**, delete the placeholder, paste `Code.gs`.
3. Left sidebar → **Project Settings** → set the **time zone** to
   `(GMT+05:30) India Standard Time` (trigger hours follow the script time zone).
4. In the editor, select `setupTriggers` and **Run** it once. Approve the
   authorization prompts (external requests + spreadsheet).

That's it. No API keys required. Every day it will:

| Time (IST) | Function | What happens |
|---|---|---|
| ~02:00 | `dailyScrape` | fetches LinkedIn guest results for each query, upserts into **Active Jobs** by `job_url`, appends **Daily Delta**, and (optionally) fetches each job's description |
| ~05:00 | `dailyStatusCheck` | URL-checks the 150 least-recently-checked active jobs, moves dead ones to **Expired Jobs** |

Tabs are created automatically. Edit the `CONFIG` block at the top of `Code.gs`
to change queries, caps, or hours. Test without waiting for the trigger: run
`dailyScrape` from the editor and check the sheet. Logs are under **Executions**
in the left sidebar.

## Known limits (why this is the "for now" option)

- **LinkedIn only** — see scope above. This is the honest ceiling of a
  browserless environment.
- **6-minute execution cap** per run — hence the modest `MAX_PER_QUERY` and the
  150-job status-check batch. Keep the query list short.
- **Shared Google IPs** — LinkedIn may rate-limit (429) from Google's servers.
  If you see 429s in the logs, lower `MAX_PER_QUERY` or run fewer queries.
- **Scale** — sized for a few hundred to ~1–2k jobs/day. Sheets get slow past
  ~50k rows.
- **Timing** is approximate: `atHour(2)` fires sometime in the 02:00–03:00 window.

When you outgrow this — or want Indeed/Naukri/Foundit — the Node pipeline in
the parent folder is the graduation path: same tab names, more portals,
Supabase as the real database, proxy support, and 25k/day budgets.
