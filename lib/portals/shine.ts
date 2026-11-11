// ─────────────────────────────────────────────────────────────────────────────
//  Shine.com — HTTP adapter (no browser, no proxy unless blocked).
//
//  Search pages are server-rendered Next.js; the result list is embedded in
//  the RSC stream (self.__next_f.push) as a react-query dehydrated state:
//  { totalCount, pageCount, hasNextPage, jobs: [{ id, title, companyName,
//  locations[], postedAt, salaryLabel, experienceLabel, detailUrl, skills }] }.
//  URLs: /job-search/<query>-jobs[-in-<city>][-<page>]. Verified live: any
//  query/city slug works (e.g. 3,367 "accounts executive" in Raipur). The
//  city filter is loose, so many results list several cities; the job's own
//  locations are stored, so matching stays correct.
// ─────────────────────────────────────────────────────────────────────────────

import { Logger, envInt, jitter } from '../util';
import { PortalAdapter, SearchParams } from './types';
import { getPreferDirect } from '../scraper/http';

/** "HR Executive" -> "hr-executive"; ".NET Developer" -> "net-developer". */
const slugify = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
const CITY_ALIAS: Record<string, string> = { bengaluru: 'bangalore', gurugram: 'gurgaon' };
/** Bare city from "Raipur, Chhattisgarh, India"; null for India-wide. */
function citySlug(location: string): string | null {
  const city = (location ?? '').split(',')[0].trim().toLowerCase();
  if (!city || city === 'india') return null;
  return slugify(CITY_ALIAS[city] ?? city);
}

type Raw = Record<string, unknown>;
interface ShineData { jobs: Raw[]; hasNextPage?: boolean; totalCount?: number }

/** Find the first object carrying a `jobs` array anywhere in a parsed tree. */
function findJobsData(node: unknown, depth = 0): ShineData | null {
  if (!node || typeof node !== 'object' || depth > 12) return null;
  if (!Array.isArray(node) && Array.isArray((node as Raw).jobs)) return node as ShineData;
  for (const v of Object.values(node as Raw)) {
    const hit = findJobsData(v, depth + 1);
    if (hit) return hit;
  }
  return null;
}

function parseShine(html: string): ShineData | null {
  const chunks = [...html.matchAll(/self\.__next_f\.push\(\[1,"((?:[^"\\]|\\.)*)"\]\)/g)];
  let stream = '';
  for (const m of chunks) {
    try { stream += JSON.parse(`"${m[1]}"`); } catch { /* skip a malformed chunk */ }
  }
  for (const line of stream.split('\n')) {
    if (!line.includes('"dehydratedAt"') || !line.includes('"jobs"')) continue;
    try {
      const hit = findJobsData(JSON.parse(line.slice(line.indexOf(':') + 1)));
      if (hit) return hit;
    } catch { /* not a JSON row */ }
  }
  return null;
}

export const shine: PortalAdapter = {
  key: 'shine',
  label: 'Shine.com',
  engine: 'http',
  enabledByDefault: false,
  async scrape(params: SearchParams, log: Logger) {
    const q = slugify(params.query);
    const city = citySlug(params.location);
    const maxPages = Math.min(Math.ceil(params.maxItems / 20), envInt('SHINE_MAX_PAGES', 2));
    const jobs: Raw[] = [];
    const seen = new Set<string>();
    for (let page = 1; page <= maxPages && jobs.length < params.maxItems; page++) {
      const url = `https://www.shine.com/job-search/${q}-jobs${city ? `-in-${city}` : ''}${page > 1 ? `-${page}` : ''}`;
      const res = await getPreferDirect(url, { log, label: `shine ${q}` });
      if (res.status !== 200) { log.warn(`shine: HTTP ${res.status} for ${url}`); break; }
      const data = parseShine(res.body);
      if (!data) { log.warn(`shine: no job data found in ${url}`); break; }
      const before = jobs.length;
      for (const j of data.jobs) {
        const detail = typeof j.detailUrl === 'string' ? `https://www.shine.com${j.detailUrl}` : null;
        if (!detail || seen.has(detail)) continue;
        seen.add(detail);
        jobs.push({
          ...j,
          url: detail,
          location: Array.isArray(j.locations) ? (j.locations as string[]).join(', ') : null,
          postedAt: j.postedAt,
          salary: j.salaryLabel,
          experience: j.experienceLabel,
        });
      }
      if (jobs.length === before || !data.hasNextPage) break;
      await jitter(800, 1800);
    }
    return jobs.slice(0, params.maxItems);
  },
};
