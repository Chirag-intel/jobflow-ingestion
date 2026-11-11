// ─────────────────────────────────────────────────────────────────────────────
//  Indeed India — browser adapter.
//
//  Indeed sits behind Cloudflare (plain HTTP → 403). A real browser passes
//  the challenge; we then read Indeed's embedded results JSON
//  (window.mosaic → jobcards) when present, and fall back to parsing the
//  rendered job cards from the DOM. fromage=<days> is the posted-within window.
// ─────────────────────────────────────────────────────────────────────────────

import { Logger, jitter } from '../util';
import { PortalAdapter, SearchParams } from './types';
import { withPage } from '../scraper/browser';

function searchUrl(query: string, location: string, days: number, start: number): string {
  const l = location && location.toLowerCase() !== 'india' ? location : 'India';
  return `https://in.indeed.com/jobs?q=${encodeURIComponent(query)}` +
    `&l=${encodeURIComponent(l)}&fromage=${days}&start=${start}`;
}

export const indeed: PortalAdapter = {
  key: 'indeed',
  label: 'Indeed India',
  engine: 'browser',
  // Works from a residential IP (e.g. your Mac) but Cloudflare returns 0 from
  // datacenter/cloud IPs like GitHub Actions. Off by default so cloud runs stay
  // HTTP-only and fast; enable locally or with PROXY_URL via PORTALS_ENABLED.
  enabledByDefault: false,
  async scrape(params: SearchParams, log: Logger) {
    return withPage(log, async (page) => {
      const jobs: Record<string, unknown>[] = [];
      const seen = new Set<string>();
      const maxPages = Math.ceil(params.maxItems / 15) + 1;

      for (let p = 0; p < maxPages && jobs.length < params.maxItems; p++) {
        try {
          await page.goto(searchUrl(params.query, params.location, params.lookbackDays, p * 10), {
            waitUntil: 'domcontentloaded', timeout: 45_000,
          });
        } catch (err) {
          log.warn(`indeed: navigation failed on page ${p}: ${(err as Error).message}`);
          break;
        }

        // Detect a Cloudflare interstitial
        if (/just a moment|verifying you are human/i.test(await page.title())) {
          log.warn('indeed: Cloudflare challenge not cleared — stopping');
          break;
        }

        // Preferred: Indeed's embedded results model
        const embedded = await page.evaluate(() => {
          // @ts-expect-error runtime globals
          const results = window.mosaic?.providerData?.['mosaic-provider-jobcards']?.metaData
            ?.mosaicProviderJobCardsModel?.results;
          return Array.isArray(results) ? results : null;
        }).catch(() => null);

        let pageJobs: Record<string, unknown>[] = [];
        if (embedded && embedded.length) {
          pageJobs = embedded.map((r: Record<string, unknown>) => ({
            ...r,
            url: r.jobkey ? `https://in.indeed.com/viewjob?jk=${r.jobkey}` : undefined,
          }));
        } else {
          // Fallback: parse rendered cards
          pageJobs = await page.$$eval('.job_seen_beacon, [data-testid="slider_item"]', (cards) =>
            cards.map((card) => {
              const q = (sel: string) => card.querySelector(sel)?.textContent?.trim() ?? '';
              const a = card.querySelector('a[data-jk], h2 a') as HTMLAnchorElement | null;
              const jk = a?.getAttribute('data-jk') ?? '';
              return {
                jobkey: jk,
                title: q('h2.jobTitle, [data-testid="jobTitle"]'),
                companyName: q('[data-testid="company-name"], .companyName'),
                location: q('[data-testid="text-location"], .companyLocation'),
                salarySnippet: q('.salary-snippet-container, [data-testid="attribute_snippet_testid"]'),
                description: q('.job-snippet, [data-testid="jobsnippet_footer"]'),
                url: jk ? `https://in.indeed.com/viewjob?jk=${jk}` : (a?.href ?? ''),
              };
            }),
          ).catch(() => []);
        }

        if (pageJobs.length === 0) {
          log.warn(`indeed: no jobs parsed on page ${p} — stopping`);
          break;
        }
        for (const j of pageJobs) {
          const url = j.url as string | undefined;
          if (!url || seen.has(url)) continue;
          seen.add(url);
          jobs.push(j);
        }
        log.info(`indeed: page ${p} → ${pageJobs.length} jobs (${jobs.length} total)`);
        await jitter(3000, 6000);
      }

      return jobs.slice(0, params.maxItems);
    }, 'indeed');
  },
};
