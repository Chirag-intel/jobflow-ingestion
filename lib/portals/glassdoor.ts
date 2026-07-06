// ─────────────────────────────────────────────────────────────────────────────
//  Glassdoor India — browser adapter.
//
//  Glassdoor is a React app behind heavy bot protection and normally shows a
//  login wall after a couple of pages when logged out. We read the embedded
//  Apollo state (window.appCache / __APOLLO_STATE__) from the first
//  server-rendered results, which is the most stable logged-out surface.
//  Kept DISABLED by default — it's the least reliable of the set and often
//  yields little without an account (which we deliberately don't automate).
// ─────────────────────────────────────────────────────────────────────────────

import { Logger } from '../util';
import { PortalAdapter, SearchParams } from './types';
import { withPage } from '../scraper/browser';

export const glassdoor: PortalAdapter = {
  key: 'glassdoor',
  label: 'Glassdoor India',
  engine: 'browser',
  enabledByDefault: false,
  async scrape(params: SearchParams, log: Logger) {
    return withPage(log, async (page) => {
      const url = `https://www.glassdoor.co.in/Job/india-${encodeURIComponent(params.query)
        .toLowerCase().replace(/%20/g, '-')}-jobs-SRCH_IL.0,5_IN115.htm`;
      try {
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 });
      } catch (err) {
        log.warn(`glassdoor: navigation failed: ${(err as Error).message}`);
        return [];
      }

      if (/verify|are you a human|captcha/i.test(await page.title())) {
        log.warn('glassdoor: bot challenge not cleared — returning nothing');
        return [];
      }

      // Pull job listings out of the embedded Apollo cache
      const raw = await page.evaluate(() => {
        // @ts-expect-error runtime globals
        const cache = window.appCache ?? window.__APOLLO_STATE__ ?? {};
        return Object.values(cache)
          .filter((v: unknown) => v && typeof v === 'object' && 'jobTitleText' in (v as object))
          .slice(0, 200);
      }).catch(() => [] as Record<string, unknown>[]);

      const jobs = (raw as Record<string, unknown>[])
        .map((r): Record<string, unknown> | null => {
          const seo = r.jobLink ?? r.seoJobLink;
          const link = typeof seo === 'string'
            ? (seo.startsWith('http') ? seo : `https://www.glassdoor.co.in${seo}`) : null;
          return link ? { ...r, url: link } : null;
        })
        .filter((j): j is Record<string, unknown> => j !== null)
        .slice(0, params.maxItems);

      log.info(`glassdoor: ${jobs.length} jobs from Apollo cache`);
      return jobs;
    });
  },
};
