// ─────────────────────────────────────────────────────────────────────────────
//  IIMJobs — HTTP adapter (no browser, no proxy unless blocked).
//
//  The site is a Next.js SPA, but its feed is a public JSON API,
//  gladiator.iimjobs.com/job/search?query=&page=, 50 jobs a page (checked
//  live). Not login-gated, despite an old comment in index.ts.
//
//  IIMJobs is an MBA / mid-senior board and its search is fuzzy and ignores
//  any city in the query: "HR Executive in Indore" returned mostly senior
//  roles elsewhere. So it runs the SENIOR role set, India-wide only (see
//  scripts/scrape-jobs.ts), and the role filter keeps the genuine matches.
//  Salary is hidden on most listings and its units are unverified: not stored.
// ─────────────────────────────────────────────────────────────────────────────

import { Logger, envInt, jitter } from '../util';
import { PortalAdapter, SearchParams } from './types';
import { getPreferDirect } from '../scraper/http';

type Raw = Record<string, unknown>;
const API = 'https://gladiator.iimjobs.com/job/search';

export const iimjobs: PortalAdapter = {
  key: 'iimjobs',
  label: 'IIMJobs',
  engine: 'http',
  enabledByDefault: false,
  async scrape(params: SearchParams, log: Logger) {
    const maxPages = Math.min(Math.ceil(params.maxItems / 50), envInt('IIMJOBS_MAX_PAGES', 2));
    const jobs: Raw[] = [];
    const seen = new Set<string>();
    for (let page = 0; page < maxPages && jobs.length < params.maxItems; page++) {
      const url = `${API}?${new URLSearchParams({ query: params.query, page: String(page), posting: '0', industry: '' })}`;
      const res = await getPreferDirect(url, {
        log, label: 'iimjobs',
        headers: { Accept: 'application/json', Origin: 'https://www.iimjobs.com', Referer: 'https://www.iimjobs.com/' },
      });
      if (res.status !== 200) { log.warn(`iimjobs: HTTP ${res.status}`); break; }
      let body: { data?: Raw[]; hasMore?: boolean };
      try { body = JSON.parse(res.body); } catch { log.warn('iimjobs: response was not JSON'); break; }
      const before = jobs.length;
      for (const j of body.data ?? []) {
        const url = typeof j.jobDetailUrl === 'string' ? j.jobDetailUrl : null;
        if (!url || seen.has(url)) continue;
        seen.add(url);
        const company = j.companyData as Raw | undefined;
        const recruiter = j.recruiter as Raw | undefined;
        const locs = Array.isArray(j.locations) ? (j.locations as Raw[]).map((l) => l.name).filter(Boolean) : [];
        jobs.push({
          ...j,
          url,
          title: j.title,
          companyName: company?.companyName,
          location: locs.join(', ') || null,
          postedAt: j.createdTimeMs,
          minimumExperience: j.min,
          maximumExperience: j.max,
          recruiterName: recruiter?.recruiterName,
          // Keep normalizer from reading these as salary/location objects.
          minSal: undefined, maxSal: undefined, companyData: undefined, recruiter: undefined,
        });
      }
      if (jobs.length === before || !body.hasMore) break;
      await jitter(800, 1800);
    }
    return jobs.slice(0, params.maxItems);
  },
};
