// ─────────────────────────────────────────────────────────────────────────────
//  Foundit (Monster India) — browser adapter.
//
//  Foundit's middleware/jobsearch JSON API rejects plain HTTP ("content
//  negotiation failed"). We drive a browser to the search page and intercept
//  the middleware/jobsearch XHR the SPA fires, reusing its session context.
// ─────────────────────────────────────────────────────────────────────────────

import { Logger, jitter } from '../util';
import { PortalAdapter, SearchParams } from './types';
import { withPage } from '../scraper/browser';

function searchUrl(query: string, location: string, page: number): string {
  const q = encodeURIComponent(query);
  // Bare city only: "Raipur, Chhattisgarh, India" makes Foundit fall back to
  // national results (0 of 19 in Raipur, checked live), as Naukri did.
  const city = (location ?? '').split(',')[0].trim();
  const loc = city && city.toLowerCase() !== 'india' ? city : 'india';
  return `https://www.foundit.in/srp/results?query=${q}&locations=${encodeURIComponent(loc)}&start=${(page - 1) * 15}`;
}

export const foundit: PortalAdapter = {
  key: 'foundit',
  label: 'Foundit (Monster India)',
  engine: 'browser',
  // Akamai-protected (403 to datacenter IPs) — needs a residential PROXY_URL.
  // Enable via PORTALS_ENABLED once a proxy is configured.
  enabledByDefault: false,
  async scrape(params: SearchParams, log: Logger) {
    return withPage(log, async (page) => {
      const jobs: Record<string, unknown>[] = [];
      const seen = new Set<string>();
      const maxPages = Math.ceil(params.maxItems / 15) + 1;

      for (let p = 1; p <= maxPages && jobs.length < params.maxItems; p++) {
        const responsePromise = page.waitForResponse(
          (r) => r.url().includes('jobsearch') && r.status() === 200,
          { timeout: 30_000 },
        ).catch(() => null);

        try {
          await page.goto(searchUrl(params.query, params.location, p), {
            waitUntil: 'domcontentloaded', timeout: 45_000,
          });
        } catch (err) {
          log.warn(`foundit: navigation failed on page ${p}: ${(err as Error).message}`);
          break;
        }

        const response = await responsePromise;
        if (!response) {
          log.warn(`foundit: no jobsearch XHR captured on page ${p} — stopping`);
          break;
        }

        let data: Record<string, unknown>;
        try { data = await response.json(); } catch { break; }

        // Foundit nests results under a few possible keys across versions
        const list = (data.jobSearchResponse as { data?: unknown[] })?.data
          ?? (data.jobs as unknown[]) ?? (data.data as unknown[]) ?? [];
        if (!Array.isArray(list) || list.length === 0) break;

        for (const raw of list as Record<string, unknown>[]) {
          const url = (raw.seoJdUrl ?? raw.jobUrl ?? raw.jdUrl) as string | undefined;
          const full = url ? (url.startsWith('http') ? url : `https://www.foundit.in${url}`) : null;
          if (!full || seen.has(full)) continue;
          seen.add(full);
          jobs.push({ ...raw, url: full });
        }
        log.info(`foundit: page ${p} → ${list.length} jobs (${jobs.length} total)`);
        await jitter(2500, 5000);
      }

      return jobs.slice(0, params.maxItems);
    }, 'foundit');
  },
};
