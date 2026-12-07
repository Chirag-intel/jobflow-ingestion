// ─────────────────────────────────────────────────────────────────────────────
//  LinkedIn Jobs — HTTP adapter (guest API, no login).
//
//  The public "seeMoreJobPostings" endpoint returns 10 server-rendered job
//  cards per page and paginates via ?start=. f_TPR=r<seconds> is the
//  posted-within window. This is LinkedIn's own logged-out job-search widget
//  data — no account, no session automation.
//
//  We fetch the list (title/company/location/url/postedAt) fast, then AFTER the
//  scraper has filtered to target roles and deduped, we hydrate each kept job's
//  full "About the job" description from its public guest detail page — see the
//  exported `hydrate()` used as PortalAdapter.hydrate. Doing it post-dedup means
//  we only fetch descriptions for the jobs we actually keep (not every list
//  row), which is what makes rich descriptions affordable at high query volume.
// ─────────────────────────────────────────────────────────────────────────────

import * as cheerio from 'cheerio';
import { Logger, envInt, jitter, pLimit } from '../util';
import { NormalizedJob, canonicalizeUrl, htmlToText, reextractRecruiter } from '../jobNormalizer';
import { PortalAdapter, SearchParams } from './types';
import { randomUserAgent } from '../scraper/http';
import { proxyInit } from '../scraper/proxy';

const LIST_URL = 'https://www.linkedin.com/jobs-guest/jobs/api/seeMoreJobPostings/search';
const DETAIL_URL = 'https://www.linkedin.com/jobs-guest/jobs/api/jobPosting';
const PAGE_SIZE = 10;
const MAX_DESC_CHARS = 20_000;

const REFUSED = new Set([403, 429, 999]);
const liStats = { requests: 0, refused: 0, rescuedByRetry: 0, gaveUp: 0 };

/**
 * GET from LinkedIn's guest API, retrying a refused request a few seconds later.
 *
 * From GitHub's IPs LinkedIn refuses ~20-50% of requests at random, at any
 * pace. The status checker measured this (Dec 4-7): pausing did not help,
 * quick retries rescued most. The shared httpGet backs off 3s then 6s and
 * then THROWS, which made scrape-jobs wait 15s, re-run the whole search from
 * page 0, and lose its pages if that failed too. LinkedIn's nightly haul fell
 * from 1,192 to 613 over Dec 4-7. This never throws: after the last attempt
 * it returns the refusal, so the caller keeps what it has.
 */
async function liGet(url: string, attempts: number): Promise<{ status: number; body: string }> {
  let last = { status: 0, body: '' };
  for (let i = 0; i < attempts; i++) {
    if (i > 0) await jitter(2_000, 5_000);
    liStats.requests++;
    try {
      const res = await fetch(url, {
        ...proxyInit(url),
        headers: {
          'User-Agent': randomUserAgent(),
          'Accept': 'text/html,application/xhtml+xml,*/*;q=0.8',
          'Accept-Language': 'en-IN,en;q=0.9',
        },
        signal: AbortSignal.timeout(20_000),
      });
      if (REFUSED.has(res.status)) {
        liStats.refused++;
        res.body?.cancel().catch(() => {});
        last = { status: res.status, body: '' };
        continue;
      }
      if (i > 0) liStats.rescuedByRetry++;
      return { status: res.status, body: (await res.text()).slice(0, 3_000_000) };
    } catch {
      last = { status: 0, body: '' };   // timeout / network error: retry like a refusal
    }
  }
  liStats.gaveUp++;
  return last;
}

interface LiJob extends Record<string, unknown> {
  jobId: string;
  title: string;
  companyName: string;
  location: string;
  url: string;
  postedAt: string | null;
}

function parseList(html: string): LiJob[] {
  const $ = cheerio.load(html);
  const out: LiJob[] = [];
  $('li').each((_, el) => {
    const card = $(el);
    const url = card.find('a.base-card__full-link').attr('href')?.split('?')[0]
      ?? card.find('a.base-search-card__title-link').attr('href')?.split('?')[0];
    const title = card.find('.base-search-card__title').text().trim();
    if (!url || !title) return;
    const urn = card.find('[data-entity-urn]').attr('data-entity-urn') ?? '';
    out.push({
      jobId: urn.split(':').pop() ?? '',
      title,
      companyName: card.find('.base-search-card__subtitle').text().trim(),
      location: card.find('.job-search-card__location').text().trim(),
      url,
      postedAt: card.find('time').attr('datetime') ?? null,
    });
  });
  return out;
}

/** Extract the numeric LinkedIn posting id from job_id or the job URL tail. */
function linkedinId(job: NormalizedJob): string | null {
  if (job.job_id && /^\d+$/.test(job.job_id)) return job.job_id;
  const m = job.job_url.match(/(\d{6,})(?:\/)?(?:\?|$)/);
  return m ? m[1] : null;
}

/**
 * Parse the "Direct message the job poster" / "Meet the hiring team" card that
 * LinkedIn includes in the guest HTML when the poster enabled it. This is a
 * real, named recruiter with a profile URL — the strongest recruiter signal we
 * can get logged-out. Sets recruiter_name + recruiter_linkedin on the job.
 */
function extractPoster($: cheerio.CheerioAPI, job: NormalizedJob): void {
  const box = $('.message-the-recruiter').first();
  if (box.length === 0) return;
  const href = box.find('a.base-card__full-link, a[href*="/in/"]').attr('href');
  if (!href || !/\/in\//.test(href)) return;
  job.recruiter_linkedin = canonicalizeUrl(href.split('?')[0]) ?? href.split('?')[0];
  const name = box.find('.sr-only').first().text().trim();
  if (name) job.recruiter_name = name;
  job.recruiter_found = true;
}

/** Fetch one job's full description (HTML → clean text) + poster + employment type. */
async function hydrateOne(job: NormalizedJob, log: Logger): Promise<boolean> {
  const id = linkedinId(job);
  if (!id) return false;
  try {
    const res = await liGet(`${DETAIL_URL}/${id}`, envInt('LINKEDIN_DETAIL_ATTEMPTS', 3));
    if (res.status !== 200) return false;
    // The detail page is the authority on whether a job is open. Search is not:
    // 27% of sampled jobs returned by search in the last 5 days were closed.
    job.status_unverified = false;
    if (/no longer accepting applications/i.test(res.body)) job.status = 'expired';
    const $ = cheerio.load(res.body);
    const html = $('.show-more-less-html__markup').html() || $('.description__text').html() || '';
    const text = htmlToText(html);
    if (text) job.job_description = text.slice(0, MAX_DESC_CHARS);
    if (!job.employment_type) {
      const et = $('.description__job-criteria-text').eq(1).text().trim();
      if (et) job.employment_type = et;
    }
    extractPoster($, job);   // named recruiter + profile URL, when present
    return Boolean(text);
  } catch (err) {
    log.warn(`linkedin: hydrate failed for ${id}: ${(err as Error).message}`);
    return false;
  }
}

/**
 * Post-dedup hydration hook. Fills the full description for every kept LinkedIn
 * job (concurrency-limited + jittered so we don't trip 429s), then re-mines the
 * description for any recruiter contact it may now contain.
 */
async function hydrate(jobs: NormalizedJob[], log: Logger): Promise<void> {
  // Unverified until a detail page says otherwise. This covers jobs past the
  // hydrate cap and failed fetches, which must not reactivate a closed job.
  for (const j of jobs) if (j.source_portal === 'linkedin') j.status_unverified = true;

  // Hydrate jobs missing a description OR missing a recruiter — the detail page
  // carries both. On daily runs freshly-scraped jobs have no description yet, so
  // this is one fetch each; it also lets a backfill re-check recruiter-less rows.
  const targets = jobs.filter((j) => j.source_portal === 'linkedin' && (!j.job_description || !j.recruiter_found));
  if (targets.length === 0) return;

  const max = envInt('LINKEDIN_HYDRATE_MAX', 3000);
  const concurrency = envInt('LINKEDIN_HYDRATE_CONCURRENCY', 3);
  const slice = targets.slice(0, max);
  log.info(`linkedin: hydrating descriptions for ${slice.length} jobs (concurrency ${concurrency})`);

  const limit = pLimit(concurrency);
  let ok = 0;
  await Promise.all(slice.map((job) => limit(async () => {
    await jitter(200, 700);
    if (await hydrateOne(job, log)) { ok++; reextractRecruiter(job); }
  })));
  const closed = jobs.filter((j) => j.source_portal === 'linkedin' && j.status === 'expired').length;
  const unverified = jobs.filter((j) => j.status_unverified).length;
  log.info(`linkedin: hydrated ${ok}/${slice.length} descriptions; ${closed} closed, ` +
    `${unverified} unverified (keep their stored status)`);
  log.info(`linkedin requests this run: ${liStats.requests}, refused ${liStats.refused}, ` +
    `rescued by retry ${liStats.rescuedByRetry}, gave up ${liStats.gaveUp}`);
}

export const linkedin: PortalAdapter = {
  key: 'linkedin',
  label: 'LinkedIn Jobs',
  engine: 'http',
  enabledByDefault: true,
  hydrate,
  async scrape(params: SearchParams, log: Logger) {
    const tpr = `r${params.lookbackDays * 86_400}`;
    const jobs: LiJob[] = [];
    const seen = new Set<string>();

    for (let start = 0; jobs.length < params.maxItems; start += PAGE_SIZE) {
      const url = `${LIST_URL}?keywords=${encodeURIComponent(params.query)}` +
        `&location=${encodeURIComponent(params.location)}&f_TPR=${tpr}&start=${start}`;
      const res = await liGet(url, envInt('LINKEDIN_LIST_ATTEMPTS', 4));
      if (res.status !== 200) {
        if (res.status === 0 || REFUSED.has(res.status)) {
          log.warn(`linkedin: still refused at start=${start} after retries — keeping the ${jobs.length} jobs ` +
            'from earlier pages');
        }
        break;
      }

      const page = parseList(res.body);
      if (page.length === 0) break;

      for (const j of page) {
        if (j.url && !seen.has(j.url)) { seen.add(j.url); jobs.push(j); }
      }
      if (page.length < PAGE_SIZE) break;   // last page
      await jitter(1500, 3500);
    }

    const capped = jobs.slice(0, params.maxItems);
    log.info(`linkedin: ${capped.length} jobs from list`);
    // Descriptions are filled later by hydrate() — after role-filtering + dedup,
    // so we only fetch detail pages for the jobs we actually keep.
    return capped;
  },
};
