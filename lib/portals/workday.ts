// ─────────────────────────────────────────────────────────────────────────────
//  Workday — career-page adapter (Tier A of the Fortune 500 / India Top 250
//  career-page expansion).
//
//  Company list comes from data/career-pages.json, generated once (and
//  re-runnable) by `npm run jobs:classify-career-pages` from the two source
//  spreadsheets in data/. Workday's public CxS job-search API is the same one
//  every Workday-hosted career site's own UI calls — no login, no anti-bot,
//  reliable from any IP including GitHub Actions.
//
//  Location filtering is two-pass: the LIST endpoint doesn't reliably expose a
//  location field across all tenants (Accenture, for one, has none — only the
//  DETAIL endpoint has an authoritative `location`), so we best-effort filter
//  at list time with whatever we can find, then re-check with the real value
//  during hydrate() and drop anything that turns out to be foreign after all.
//
//  Runaway-fan-out guardrail (learned from the status-check overrun): 98
//  companies, some with thousands of open reqs, could otherwise blow the
//  pipeline's time budget the same way. The LIST phase runs under a hard
//  wall-clock budget (WORKDAY_SCRAPE_MAX_MINUTES) and a per-company page cap;
//  whatever isn't reached this run is picked up next run.
// ─────────────────────────────────────────────────────────────────────────────

import * as fs from 'fs';
import * as path from 'path';
import { Logger, envInt, jitter, pLimit } from '../util';
import { NormalizedJob, htmlToText, reextractRecruiter } from '../jobNormalizer';
import { PortalAdapter, SearchParams } from './types';
import { httpGet } from '../scraper/http';
import { proxyInit } from '../scraper/proxy';
import { isRelevantLocation } from './location';

interface WorkdayCompany {
  company: string;
  workdayTenant: string;
  workdayHost: string;
  workdaySite: string;
}

const DATA_FILE = path.resolve(__dirname, '..', '..', 'data', 'career-pages.json');

/** Never throws — an absent/unclassified data file just means this portal yields nothing. */
function loadCompanies(log: Logger): WorkdayCompany[] {
  try {
    const raw = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')) as Record<string, unknown>[];
    return raw
      .filter((r) => r.platform === 'workday' && r.workdayTenant && r.workdayHost && r.workdaySite)
      .map((r) => ({
        company: String(r.company),
        workdayTenant: String(r.workdayTenant),
        workdayHost: String(r.workdayHost),
        workdaySite: String(r.workdaySite),
      }));
  } catch (err) {
    log.warn(`workday: data/career-pages.json unavailable (${(err as Error).message}) — run ` +
      `'npm run jobs:classify-career-pages' first. Portal yields nothing this run.`);
    return [];
  }
}

function baseUrl(c: WorkdayCompany): string {
  return `https://${c.workdayTenant}.${c.workdayHost}.myworkdayjobs.com`;
}

interface RawListJob {
  title?: string;
  externalPath?: string;
  locationsText?: string;
  bulletFields?: string[];
}

/** Best-effort location from a list-endpoint job when locationsText is absent. */
function guessLocation(j: RawListJob): string | null {
  if (j.locationsText) return j.locationsText;
  const rest = (j.bulletFields ?? []).slice(1);   // [0] is usually the requisition id
  return rest.find((f) => /[a-zA-Z]/.test(f)) ?? null;
}

/** Trailing requisition id in the externalPath, e.g. ".../Foo_R563893" → "R563893". */
function guessReqId(externalPath: string | undefined): string | null {
  const m = externalPath?.match(/_([A-Za-z0-9-]+)$/);
  return m ? m[1] : null;
}

// Workday's CxS API silently caps `limit` at 20 — anything above that returns
// a generic HTTP 400 with no useful message (confirmed live: 20 → 200, 25 →
// 400). Do not raise this without re-verifying.
const PAGE_SIZE = 20;
const LIST_TIMEOUT_MS = 15_000;

async function fetchCompanyList(c: WorkdayCompany, maxPages: number, log: Logger): Promise<Record<string, unknown>[]> {
  const jobs: Record<string, unknown>[] = [];
  for (let page = 0; page < maxPages; page++) {
    const offset = page * PAGE_SIZE;
    let res: Response;
    try {
      const listUrl = `${baseUrl(c)}/wday/cxs/${c.workdayTenant}/${c.workdaySite}/jobs`;
      res = await fetch(listUrl, {
        ...proxyInit(listUrl),
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ appliedFacets: {}, limit: PAGE_SIZE, offset, searchText: '' }),
        signal: AbortSignal.timeout(LIST_TIMEOUT_MS),
      });
    } catch (err) {
      log.warn(`workday: ${c.company} list fetch failed: ${(err as Error).message}`);
      break;
    }
    if (!res.ok) {
      // A dead/misclassified tenant-site 404s or 400s — skip the company, don't fail the portal.
      if (page === 0) log.warn(`workday: ${c.company} — HTTP ${res.status}, skipping (stale tenant/site)`);
      break;
    }
    let data: { total?: number; jobPostings?: RawListJob[] };
    try { data = await res.json(); } catch { break; }
    const postings = data.jobPostings ?? [];
    if (postings.length === 0) break;

    for (const j of postings) {
      const location = guessLocation(j);
      if (!isRelevantLocation(location)) continue;   // best-effort pre-filter; hydrate() re-checks authoritatively
      const externalPath = j.externalPath ?? '';
      jobs.push({
        id: guessReqId(externalPath),
        title: j.title,
        companyName: c.company,
        location,
        // externalPath always starts with '/' per Workday's API — baseUrl(c)
        // never ends in one, so this needs an explicit separating slash.
        // (Previously missing — every Workday job_url was malformed, e.g.
        // "myworkdayjobs.comcomcast_careers/job/..." with no slash before the
        // site name, an invalid hostname that fails outright when fetched.)
        url: `${baseUrl(c)}/${c.workdaySite}${externalPath}`,
        // Kept for hydrate() — simplest to store the exact detail URL now,
        // while we still have tenant/host/site in scope, than re-derive later.
        _workdayDetailUrl: `${baseUrl(c)}/wday/cxs/${c.workdayTenant}/${c.workdaySite}${externalPath}`,
      });
    }
    if (postings.length < PAGE_SIZE) break;
    if (typeof data.total === 'number' && offset + PAGE_SIZE >= data.total) break;
    await jitter(150, 400);
  }
  return jobs;
}

export const workday: PortalAdapter = {
  key: 'workday',
  label: 'Workday (Fortune 500 / India Top 250 career pages)',
  engine: 'http',
  enabledByDefault: true,
  usesQueries: false,   // company-driven, not search-query-driven — one pass covers everything
  async scrape(params: SearchParams, log: Logger) {
    const companies = loadCompanies(log);
    if (companies.length === 0) return [];

    const maxPagesPerCompany = envInt('WORKDAY_MAX_PAGES_PER_COMPANY', 10);   // 500 postings/company cap
    const concurrency = envInt('WORKDAY_LIST_CONCURRENCY', 6);
    const budgetMs = envInt('WORKDAY_SCRAPE_MAX_MINUTES', 15) * 60_000;
    const deadline = Date.now() + budgetMs;

    log.info(`workday: ${companies.length} companies to scan (budget ${budgetMs / 60_000}min, ` +
      `concurrency ${concurrency}, ≤${maxPagesPerCompany} pages/company)`);

    const limit = pLimit(concurrency);
    let scanned = 0;
    let skippedOnBudget = 0;
    const results = await Promise.all(companies.map((c) => limit(async () => {
      if (Date.now() > deadline) { skippedOnBudget++; return []; }   // next run picks up remaining companies
      const jobs = await fetchCompanyList(c, maxPagesPerCompany, log);
      scanned++;
      return jobs;
    })));

    if (skippedOnBudget) {
      log.warn(`workday: time budget reached — ${skippedOnBudget} companies skipped this run (picked up next run)`);
    }
    const all = results.flat();
    log.info(`workday: scanned ${scanned}/${companies.length} companies → ${all.length} India/remote-relevant jobs (pre-role-filter)`);
    return all.slice(0, params.maxItems);
  },

  async hydrate(jobs: NormalizedJob[], log: Logger): Promise<void> {
    const targets = jobs
      .map((job, index) => ({ job, index }))
      .filter(({ job }) => job.source_portal === 'workday');
    if (targets.length === 0) return;

    const max = envInt('WORKDAY_HYDRATE_MAX', 1500);
    const concurrency = envInt('WORKDAY_HYDRATE_CONCURRENCY', 5);
    const slice = targets.slice(0, max);
    log.info(`workday: hydrating ${slice.length} jobs (concurrency ${concurrency})`);

    const limit = pLimit(concurrency);
    const dropIndexes: number[] = [];
    let hydrated = 0;

    await Promise.all(slice.map(({ job, index }) => limit(async () => {
      const detailUrl = (job.raw as Record<string, unknown> | undefined)?._workdayDetailUrl as string | undefined;
      if (!detailUrl) return;
      await jitter(100, 350);
      try {
        const res = await httpGet(detailUrl, { label: `workday detail ${job.company_name ?? ''}` });
        if (res.status !== 200) return;
        const data = JSON.parse(res.body) as { jobPostingInfo?: Record<string, unknown> };
        const info = data.jobPostingInfo ?? {};
        const location = (info.location as string | undefined) ?? job.location;

        // Authoritative location, now that we have it — drop if it turns out foreign.
        if (!isRelevantLocation(location)) { dropIndexes.push(index); return; }
        if (location) job.location = location;

        const descHtml = info.jobDescription as string | undefined;
        if (descHtml) job.job_description = htmlToText(descHtml).slice(0, 20_000);
        if (typeof info.startDate === 'string') job.posted_date = info.startDate;   // real ISO date
        if (!job.employment_type && typeof info.timeType === 'string') job.employment_type = info.timeType;

        reextractRecruiter(job);
        hydrated++;
      } catch (err) {
        log.warn(`workday: hydrate failed for ${job.job_url}: ${(err as Error).message}`);
      }
    })));

    // Remove confirmed-foreign jobs. Splice from the end so earlier indexes stay valid.
    for (const i of dropIndexes.sort((a, b) => b - a)) jobs.splice(i, 1);
    log.info(`workday: hydrated ${hydrated}/${slice.length}; dropped ${dropIndexes.length} confirmed non-India after detail check`);
  },
};
