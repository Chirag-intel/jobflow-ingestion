// ─────────────────────────────────────────────────────────────────────────────
//  LinkedIn Jobs — HTTP adapter (guest API, no login).
//
//  The public "seeMoreJobPostings" endpoint returns 10 server-rendered job
//  cards per page and paginates via ?start=. f_TPR=r<seconds> is the
//  posted-within window. This is LinkedIn's own logged-out job-search widget
//  data — no account, no session automation.
//
//  We fetch the list (title/company/location/url/postedAt), then optionally
//  hydrate each job's description from its public guest detail page, throttled.
// ─────────────────────────────────────────────────────────────────────────────

import * as cheerio from 'cheerio';
import { Logger, jitter, sleep } from '../util';
import { PortalAdapter, SearchParams } from './types';
import { httpGet } from '../scraper/http';

const LIST_URL = 'https://www.linkedin.com/jobs-guest/jobs/api/seeMoreJobPostings/search';
const PAGE_SIZE = 10;
const HYDRATE_LIMIT = 40; // cap detail-page fetches per run to stay polite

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

async function hydrateDescription(job: LiJob, log: Logger): Promise<void> {
  try {
    const detailUrl = `https://www.linkedin.com/jobs-guest/jobs/api/jobPosting/${job.jobId}`;
    const res = await httpGet(detailUrl, { log, label: `linkedin detail ${job.jobId}` });
    if (res.status !== 200) return;
    const $ = cheerio.load(res.body);
    job.description = $('.show-more-less-html__markup').text().trim()
      || $('.description__text').text().trim() || undefined;
    job.employmentType = $('.description__job-criteria-text').eq(1).text().trim() || undefined;
    job.experience = $('.description__job-criteria-text').eq(0).text().trim() || undefined;
  } catch (err) {
    log.warn(`linkedin: description hydrate failed for ${job.jobId}: ${(err as Error).message}`);
  }
}

export const linkedin: PortalAdapter = {
  key: 'linkedin',
  label: 'LinkedIn Jobs',
  engine: 'http',
  enabledByDefault: true,
  async scrape(params: SearchParams, log: Logger) {
    const tpr = `r${params.lookbackDays * 86_400}`;
    const jobs: LiJob[] = [];
    const seen = new Set<string>();

    for (let start = 0; jobs.length < params.maxItems; start += PAGE_SIZE) {
      const url = `${LIST_URL}?keywords=${encodeURIComponent(params.query)}` +
        `&location=${encodeURIComponent(params.location)}&f_TPR=${tpr}&start=${start}`;
      const res = await httpGet(url, { log, label: `linkedin list start=${start}` });

      if (res.status === 429 || res.status === 403) {
        log.warn(`linkedin: blocked at start=${start} (${res.status}) — stopping pagination`);
        break;
      }
      if (res.status !== 200) break;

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

    // Description hydration is OFF by default: it costs one extra request per
    // job and triggers 429s at high query volume. LinkedIn recruiter data is
    // absent logged-out anyway, so list data (title/company/location/date) is
    // enough. Enable with LINKEDIN_HYDRATE=true for richer descriptions.
    if (process.env.LINKEDIN_HYDRATE === 'true') {
      const limit = parseInt(process.env.LINKEDIN_HYDRATE_LIMIT ?? String(HYDRATE_LIMIT), 10);
      for (const job of capped.slice(0, limit)) {
        await hydrateDescription(job, log);
        await sleep(800);
      }
    }

    return capped;
  },
};
