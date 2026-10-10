// ─────────────────────────────────────────────────────────────────────────────
//  Oracle Cloud (Fusion Recruiting Cloud) — career-page adapter (Tier A/B
//  discovered during the career-page volume expansion).
//
//  Company list comes from data/career-pages.json filtered to
//  platform === 'oraclecloud'. Public REST API, no login, no anti-bot:
//    GET /hcmRestApi/resources/latest/recruitingCEJobRequisitions
//  — the same endpoint the career site's own UI calls. Confirmed live against
//  JPMorgan Chase: 7,436 total open reqs, clean structured location data
//  (PrimaryLocationCountry = ISO code, not free text like Workday).
//
//  Real, but more structurally varied than Workday: the marketing URL is
//  often a VANITY DOMAIN (e.g. krogerfamilycareers.com) that does not itself
//  serve the API — the real backend is a discoverable *.oraclecloud.com host,
//  in one of two formats (tenant.fa.oraclecloud.com or
//  tenant.fa.REGION.oraclecloud.com), and the "site number" path segment
//  format also varies (CX_1001 / CX_2001 / bare CX). The classifier
//  (scripts/classify-career-pages.ts) requires BOTH host and site number to
//  resolve before tagging a company 'oraclecloud' — a company whose pattern
//  doesn't resolve cleanly is left unclassified rather than guessed at.
//
//  Same runaway-fan-out guardrail as workday.ts: wall-clock budget + per-
//  company page cap, since a handful of these tenants (JPMorgan, Kroger) are
//  enormous.
// ─────────────────────────────────────────────────────────────────────────────

import * as fs from 'fs';
import * as path from 'path';
import { Logger, envInt, jitter, pLimit } from '../util';
import { NormalizedJob, htmlToText, reextractRecruiter } from '../jobNormalizer';
import { PortalAdapter, SearchParams } from './types';
import { httpGet } from '../scraper/http';
import { proxyInit } from '../scraper/proxy';
import { isRelevantLocation } from './location';

interface OracleCompany {
  company: string;
  oracleHost: string;
  oracleSiteNumber: string;
}

const DATA_FILE = path.resolve(__dirname, '..', '..', 'data', 'career-pages.json');

function loadCompanies(log: Logger): OracleCompany[] {
  try {
    const raw = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')) as Record<string, unknown>[];
    return raw
      .filter((r) => r.platform === 'oraclecloud' && r.oracleHost && r.oracleSiteNumber)
      .map((r) => ({
        company: String(r.company),
        oracleHost: String(r.oracleHost),
        oracleSiteNumber: String(r.oracleSiteNumber),
      }));
  } catch (err) {
    log.warn(`oraclecloud: data/career-pages.json unavailable (${(err as Error).message}) — run ` +
      `'npm run jobs:classify-career-pages' first. Portal yields nothing this run.`);
    return [];
  }
}

interface RawReq {
  Id?: string;
  Title?: string;
  PostedDate?: string;
  PrimaryLocation?: string;
  PrimaryLocationCountry?: string;
  WorkplaceType?: string;
  JobFunction?: string;
}

/** True when a job is India-based or remote, using Oracle's structured country field first. */
function isIndiaOrRemote(r: RawReq): boolean {
  if (r.PrimaryLocationCountry === 'IN') return true;
  if (r.WorkplaceType && /remote/i.test(r.WorkplaceType)) return true;
  return isRelevantLocation(r.PrimaryLocation ?? null);
}

const PAGE_SIZE = 100;   // Oracle accepts far larger pages than Workday's 20-cap (verified live to 200)
const LIST_TIMEOUT_MS = 15_000;

async function fetchCompanyList(c: OracleCompany, maxPages: number, log: Logger): Promise<Record<string, unknown>[]> {
  const jobs: Record<string, unknown>[] = [];
  for (let page = 0; page < maxPages; page++) {
    const offset = page * PAGE_SIZE;
    const url = `https://${c.oracleHost}/hcmRestApi/resources/latest/recruitingCEJobRequisitions` +
      `?onlyData=true&expand=requisitionList` +
      `&finder=findReqs;siteNumber=${encodeURIComponent(c.oracleSiteNumber)},limit=${PAGE_SIZE},offset=${offset}`;

    let res: Response;
    try {
      res = await fetch(url, { ...proxyInit(url), signal: AbortSignal.timeout(LIST_TIMEOUT_MS) });
    } catch (err) {
      log.warn(`oraclecloud: ${c.company} list fetch failed: ${(err as Error).message}`);
      break;
    }
    if (!res.ok) {
      if (page === 0) log.warn(`oraclecloud: ${c.company} — HTTP ${res.status}, skipping (stale host/site)`);
      break;
    }
    let data: { items?: { TotalJobsCount?: number; requisitionList?: RawReq[] }[] };
    try { data = await res.json(); } catch { break; }
    const wrapper = data.items?.[0];
    const reqs = wrapper?.requisitionList ?? [];
    if (reqs.length === 0) break;

    for (const r of reqs) {
      if (!isIndiaOrRemote(r)) continue;
      if (!r.Id || !r.Title) continue;
      const detailUrl = `https://${c.oracleHost}/hcmRestApi/resources/latest/recruitingCEJobRequisitionDetails` +
        `?onlyData=true&expand=all&finder=ById;Id=%22${encodeURIComponent(r.Id)}%22,siteNumber=${encodeURIComponent(c.oracleSiteNumber)}`;
      jobs.push({
        id: r.Id,
        title: r.Title,
        companyName: c.company,
        location: r.PrimaryLocation ?? null,
        postedDate: r.PostedDate,
        url: `https://${c.oracleHost}/hcmUI/CandidateExperience/en/sites/${c.oracleSiteNumber}/job/${r.Id}`,
        _oracleDetailUrl: detailUrl,
      });
    }
    if (reqs.length < PAGE_SIZE) break;
    const total = wrapper?.TotalJobsCount;
    if (typeof total === 'number' && offset + PAGE_SIZE >= total) break;
    await jitter(150, 400);
  }
  return jobs;
}

export const oraclecloud: PortalAdapter = {
  key: 'oraclecloud',
  label: 'Oracle Cloud (Fortune 500 career pages)',
  engine: 'http',
  enabledByDefault: true,
  usesQueries: false,
  async scrape(params: SearchParams, log: Logger) {
    const companies = loadCompanies(log);
    if (companies.length === 0) return [];

    const maxPagesPerCompany = envInt('ORACLE_MAX_PAGES_PER_COMPANY', 15);   // 1500 reqs/company scanned
    const concurrency = envInt('ORACLE_LIST_CONCURRENCY', 6);
    const budgetMs = envInt('ORACLE_SCRAPE_MAX_MINUTES', 15) * 60_000;
    const deadline = Date.now() + budgetMs;

    log.info(`oraclecloud: ${companies.length} companies to scan (budget ${budgetMs / 60_000}min, ` +
      `concurrency ${concurrency}, ≤${maxPagesPerCompany} pages/company)`);

    const limit = pLimit(concurrency);
    let scanned = 0;
    let skippedOnBudget = 0;
    const results = await Promise.all(companies.map((c) => limit(async () => {
      if (Date.now() > deadline) { skippedOnBudget++; return []; }
      const jobs = await fetchCompanyList(c, maxPagesPerCompany, log);
      scanned++;
      return jobs;
    })));

    if (skippedOnBudget) {
      log.warn(`oraclecloud: time budget reached — ${skippedOnBudget} companies skipped this run (picked up next run)`);
    }
    const all = results.flat();
    log.info(`oraclecloud: scanned ${scanned}/${companies.length} companies → ${all.length} India/remote-relevant jobs (pre-role-filter)`);
    return all.slice(0, params.maxItems);
  },

  async hydrate(jobs: NormalizedJob[], log: Logger): Promise<void> {
    const targets = jobs
      .map((job, index) => ({ job, index }))
      .filter(({ job }) => job.source_portal === 'oraclecloud');
    if (targets.length === 0) return;

    const max = envInt('ORACLE_HYDRATE_MAX', 1500);
    const concurrency = envInt('ORACLE_HYDRATE_CONCURRENCY', 5);
    const slice = targets.slice(0, max);
    log.info(`oraclecloud: hydrating ${slice.length} jobs (concurrency ${concurrency})`);

    const limit = pLimit(concurrency);
    const dropIndexes: number[] = [];
    let hydrated = 0;

    await Promise.all(slice.map(({ job, index }) => limit(async () => {
      const detailUrl = (job.raw as Record<string, unknown> | undefined)?._oracleDetailUrl as string | undefined;
      if (!detailUrl) return;
      await jitter(100, 350);
      try {
        const res = await httpGet(detailUrl, { label: `oraclecloud detail ${job.company_name ?? ''}` });
        if (res.status !== 200) return;
        const data = JSON.parse(res.body) as { items?: Record<string, unknown>[] };
        const info = data.items?.[0] ?? {};
        const req = info as RawReq;

        // Authoritative re-check now that we have the detail record.
        if (!isIndiaOrRemote(req)) { dropIndexes.push(index); return; }
        if (req.PrimaryLocation) job.location = req.PrimaryLocation;

        const descHtml = (info.ExternalDescriptionStr as string | undefined) ?? (info.ShortDescriptionStr as string | undefined);
        if (descHtml) job.job_description = htmlToText(descHtml).slice(0, 20_000);
        if (typeof info.ExternalPostedStartDate === 'string') job.posted_date = String(info.ExternalPostedStartDate).slice(0, 10);
        const contactName = info.ExternalContactName as string | undefined;
        const contactEmail = info.ExternalContactEmail as string | undefined;
        if (contactName && !job.recruiter_name) job.recruiter_name = contactName;
        if (contactEmail && !job.recruiter_email) job.recruiter_email = contactEmail;

        reextractRecruiter(job);
        hydrated++;
      } catch (err) {
        log.warn(`oraclecloud: hydrate failed for ${job.job_url}: ${(err as Error).message}`);
      }
    })));

    for (const i of dropIndexes.sort((a, b) => b - a)) jobs.splice(i, 1);
    log.info(`oraclecloud: hydrated ${hydrated}/${slice.length}; dropped ${dropIndexes.length} confirmed non-India after detail check`);
  },
};
