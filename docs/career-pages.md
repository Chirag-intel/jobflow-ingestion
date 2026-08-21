# Career-page expansion (Fortune 500 + India Top 250)

Adds direct scraping of company career pages to the existing LinkedIn +
Greenhouse/Lever/Ashby portals, sourced from two company lists:

- `data/fortune500-career-pages.xlsx` — Fortune 500 (US), ranks 1–500
- `data/india-top250-career-pages.xlsx` — top 250 India-headquartered companies

750 companies total, each with a "Career Page URL." A URL alone doesn't tell
you whether a site is scrapeable, so a one-time classifier
(`npm run jobs:classify-career-pages`) visits every URL and detects the
recruiting platform behind it, writing `data/career-pages.json`.

## Methodology

One plain HTTP GET per URL (redirects followed, ~8s timeout, no browser/JS
execution), matching the final URL + HTML against known platform signatures
(Workday, Greenhouse, Lever, Ashby, and several others detected but not yet
implemented). This is a lightweight, static-HTML check — a platform whose
signature only appears after JS execution (some SPAs) may be under-detected
and land in `unknown_custom` even though it's technically scrapeable with a
browser. Re-run the classifier periodically; companies migrate ATS platforms
and links rot (`data/career-pages.json` records `checkedAt` per entry).

## Results (last run: see `checkedAt` in the data file)

| Platform | Count | Status |
|---|---:|---|
| **Workday** | 98 | ✅ **Implemented** — `lib/portals/workday.ts` |
| **Oracle Cloud** | 27 | ✅ **Implemented** — `lib/portals/oraclecloud.ts`. Higher yield/company than Workday: some tenants (JPMorgan) have 7,000+ open reqs. |
| Greenhouse / Lever | 2 | ✅ Already implemented — tokens added to `atsBoards.ts` |
| unknown_custom | 446 | ❌ Not scrapeable — fully custom portal or bot-blocked |
| unreachable | 55 | ❌ Not scrapeable — dead link, timeout, or the source list is stale |
| Phenom People | 44 | ⏸ Detected, not implemented (Tier B) — see notes below |
| iCIMS | 28 | ⏸ Detected, not implemented (Tier B) |
| SuccessFactors | 27 | ⏸ Detected, not implemented (Tier B) |
| Eightfold | 13 | ⏸ Detected, not implemented (Tier B) |
| Taleo (legacy) | 6 | ⏸ Detected, not implemented — pre-Oracle-Cloud generation, different API |
| SmartRecruiters | 2 | ⏸ Detected, not implemented (Tier B) |
| Avature | 2 | ⏸ Detected, not implemented (Tier B) |

**~59% of the 750 companies (unknown_custom + unreachable) are not
scrapeable** with this approach — same treatment as Wellfound/Instahyre/IIMJobs
elsewhere in this project: documented, not silently dropped, not hacked
together with a fragile generic scraper.

**Workday skews heavily toward the Fortune 500** (95/500, 19%) and is nearly
absent among India-headquartered companies (2/250) — expected, Workday is a
US-centric enterprise HR platform. Most of the India-relevant yield from
Workday will be **India job postings at US-parent multinationals**
(Accenture, Stryker, Cigna, …), which the existing India/remote location
filter (`lib/portals/location.ts`) already isolates correctly — confirmed live:
Accenture alone returned dozens of India-based AI/Data roles in testing.

## Tier B — detected but not implemented

Phenom People, iCIMS, SuccessFactors, Eightfold, legacy Taleo, SmartRecruiters,
and Avature together cover ~120 companies (16% of the list) but each needs its
own reverse-engineered adapter. Phenom People's API exists
(`/api/apply/v2/jobs`) but rejected a naive `domain=` guess with "Tenant not
identified" — the correct tenant parameter isn't the company's own domain and
needs per-company (or per-page) discovery; SuccessFactors' page didn't yield a
detectable API signature via a plain GET at all (likely JS-rendered). Per the
agreed scope, these are **documented, not built**, for now — see
`data/career-pages.json` for the exact company list per platform.

## Workday adapter — technical notes

- Public API, no login, no anti-bot: `POST /wday/cxs/{tenant}/{site}/jobs`.
  Same endpoint the career site's own UI calls.
- **`limit` is capped at 20 server-side** — anything higher returns a generic
  `HTTP 400` with no useful error message. Confirmed live; don't raise
  `PAGE_SIZE` in `workday.ts` without re-verifying.
- Some tenants prefix the site with a UI locale (`en-US/Comcast_Careers`) —
  the classifier strips a leading locale segment so the CxS API gets the real
  site name, not the locale.
- The list endpoint doesn't reliably expose location (Accenture's has none —
  only `bulletFields`, an unstructured list). Location is filtered twice:
  best-effort at list time, then authoritatively re-checked during hydration
  (the per-job detail call) — a job that turns out foreign after the detail
  check is dropped, not upserted.
- Guardrail against runaway fan-out (learned from the earlier status-check
  overrun): the whole list-scanning phase runs under a hard wall-clock budget
  (`WORKDAY_SCRAPE_MAX_MINUTES`, default 15) plus a per-company page cap
  (`WORKDAY_MAX_PAGES_PER_COMPANY`, default 10 → 200 postings/company). A
  company not reached in time is picked up on the next daily run.

## Oracle Cloud adapter — technical notes

- Public REST API, no login: `GET /hcmRestApi/resources/latest/recruitingCEJobRequisitions`
  — the same endpoint the career site's own UI calls. Confirmed live against
  JPMorgan Chase: **7,436 total open reqs**, one of the largest single-tenant
  inventories of any source in this pipeline.
- Structurally more varied than Workday, so the classifier requires **both**
  a resolved backend host and site number before tagging a company usable —
  27 of 28 detected companies resolved cleanly; the rest fall back to
  `unknown_custom` rather than being guessed at:
  - The marketing URL is often a **vanity domain** (`krogerfamilycareers.com`)
    that does not itself serve the API — the real backend is a discoverable
    `*.oraclecloud.com` host, extracted from the page HTML.
  - That backend host comes in multiple formats: `tenant.fa.oraclecloud.com`
    (JPMorgan) vs `tenant.fa.us2.oraclecloud.com` (Kroger) vs
    `tenant.fa.ocs.oraclecloud.com` (Honeywell) — region/deployment segment
    varies.
  - The "site number" path segment also varies: `CX_1001`, `CX_2001`, bare
    `CX`, or a custom name (`Honeywell`, `WMCareers`).
- Location filtering is more reliable than Workday's: `PrimaryLocationCountry`
  is a clean ISO code (`IN`), not free text — checked first, with the same
  free-text/remote fallback (`lib/portals/location.ts`) for the rest.
- The detail endpoint occasionally populates `ExternalContactName` /
  `ExternalContactEmail` directly — a structured recruiter contact field none
  of the other sources have. Wired into recruiter enrichment when present.
- Live-tested: 27 companies, a 5-page-per-company cap, → **1,066 India/remote-
  relevant postings** pre-role-filter (vs Workday's 254 from 97 companies at a
  similar cap) — confirms this is the higher-yield-per-company source.
- Same runaway-fan-out guardrail as Workday: wall-clock budget
  (`ORACLE_SCRAPE_MAX_MINUTES`) + per-company page cap
  (`ORACLE_MAX_PAGES_PER_COMPANY`). Oracle's `limit` isn't capped at 20 like
  Workday's (verified up to 200), so pages are larger (100/page default).

## Cross-portal duplicate resolution

The same job can now legitimately appear twice — once via LinkedIn, once via
the company's own career page — with two different `job_url`s, which the
existing job_url-uniqueness upsert can't catch. Every scraped job gets a
`dedupe_fingerprint` (normalized company + title + city) computed at
normalize time (`lib/jobNormalizer.ts`); after all portals finish, a
reconciliation pass (`reconcileDuplicates` in `lib/supabase.ts`, run from
`scripts/scrape-jobs.ts`) groups active jobs by fingerprint and, for any
group with more than one row, keeps the row with the **freshest
`posted_date` as canonical** and marks the rest `duplicate_of` that row's id.

Duplicate rows are **never deleted** — full audit trail stays in Supabase —
they're just excluded from the Google Sheet and from `fetchTargetedJobs`
(`duplicate_of is null`). Matching is deliberately conservative (near-exact,
not fuzzy): a missed duplicate is preferable to two different jobs wrongly
merged into one.

## Extending

To add a new career-page platform (Tier B → implemented): follow the
`lib/portals/workday.ts` or `lib/portals/oraclecloud.ts` pattern — a
`PortalAdapter` with `usesQueries: false` that reads its company subset from
`data/career-pages.json` (filter by `platform`), plus a `hydrate()` step for
per-job detail/description. Register it in `lib/portals/index.ts`. If the
platform's list endpoint doesn't reliably expose location (Workday's
problem) or needs multi-part identifiers with format variance (Oracle
Cloud's problem), expect to spend real time on classifier detection before
the adapter itself — that was true for both existing career-page adapters.

To add specific companies (not from the bulk lists) that happen to already run
Greenhouse/Lever/Ashby: add their board token to `lib/portals/atsBoards.ts`
directly — no new adapter needed.
