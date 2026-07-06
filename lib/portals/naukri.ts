// ─────────────────────────────────────────────────────────────────────────────
//  Naukri.com — browser adapter.
//
//  Naukri's jobapi/v3/search JSON endpoint rejects plain HTTP with
//  "recaptcha required" (needs a per-session Nkparam token their JS mints).
//  So we drive a real browser to the HTML search page and INTERCEPT the
//  jobapi/v3/search XHR the page fires itself — reusing Naukri's own token.
//  Pagination is done by navigating page URLs; each nav triggers a fresh XHR.
// ─────────────────────────────────────────────────────────────────────────────

import { Logger, jitter } from '../util';
import { PortalAdapter, SearchParams } from './types';
import { withPage } from '../scraper/browser';

// Naukri's internal city naming
const LOC_MAP: Record<string, string> = {
  gurugram: 'gurgaon', 'delhi ncr': 'delhi', bengaluru: 'bangalore',
  'remote / wfh': 'work-from-home', remote: 'work-from-home',
};
const slug = (s: string) => (LOC_MAP[s.toLowerCase().trim()] ?? s).toLowerCase().replace(/\s+/g, '-');

function searchUrl(query: string, location: string, page: number): string {
  const kw = query.toLowerCase().replace(/\s+/g, '-');
  const loc = location && location.toLowerCase() !== 'india' ? `-in-${slug(location)}` : '';
  const base = `https://www.naukri.com/${kw}-jobs${loc}`;
  return page > 1 ? `${base}-${page}` : base;
}

export const naukri: PortalAdapter = {
  key: 'naukri',
  label: 'Naukri.com',
  engine: 'browser',
  // Naukri is Akamai-protected: returns 403 to datacenter IPs / headless.
  // Needs a residential PROXY_URL to clear. Enable via PORTALS_ENABLED once
  // a proxy is configured.
  enabledByDefault: false,
  async scrape(params: SearchParams, log: Logger) {
    return withPage(log, async (page) => {
      const jobs: Record<string, unknown>[] = [];
      const seen = new Set<string>();
      const maxPages = Math.ceil(params.maxItems / 20) + 1;

      for (let p = 1; p <= maxPages && jobs.length < params.maxItems; p++) {
        // Capture the search XHR this navigation will trigger
        const responsePromise = page.waitForResponse(
          (r) => r.url().includes('jobapi/v3/search') && r.status() === 200,
          { timeout: 30_000 },
        ).catch(() => null);

        try {
          await page.goto(searchUrl(params.query, params.location, p), {
            waitUntil: 'domcontentloaded', timeout: 45_000,
          });
        } catch (err) {
          log.warn(`naukri: navigation failed on page ${p}: ${(err as Error).message}`);
          break;
        }

        const response = await responsePromise;
        if (!response) {
          log.warn(`naukri: no search XHR captured on page ${p} (likely challenged) — stopping`);
          break;
        }

        let data: { jobDetails?: unknown[] };
        try {
          data = await response.json();
        } catch {
          log.warn(`naukri: could not parse search JSON on page ${p}`);
          break;
        }

        const details = Array.isArray(data.jobDetails) ? data.jobDetails : [];
        if (details.length === 0) break;

        for (const raw of details as Record<string, unknown>[]) {
          const url = typeof raw.jdURL === 'string'
            ? (raw.jdURL.startsWith('http') ? raw.jdURL : `https://www.naukri.com${raw.jdURL}`)
            : null;
          if (!url || seen.has(url)) continue;
          seen.add(url);
          jobs.push({ ...raw, url });
        }
        log.info(`naukri: page ${p} → ${details.length} jobs (${jobs.length} total)`);
        await jitter(2500, 5000);
      }

      return jobs.slice(0, params.maxItems);
    });
  },
};
