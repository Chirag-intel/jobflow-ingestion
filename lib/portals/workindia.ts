// ─────────────────────────────────────────────────────────────────────────────
//  WorkIndia — HTTP adapter (no browser, no proxy unless blocked).
//
//  Entry-level and blue/grey-collar jobs, city-first. Search pages are
//  server-rendered with the result list in window.__ROUTE_DATA__ = {count,
//  data: [...]}. URLs: /<query>-jobs-in-<city>/. WorkIndia maps the query
//  onto its own categories (e.g. "accounts-executive" -> accounts), so
//  results are looser than the query; the role filter discards misses, and
//  direct requests cost nothing. Only page 1 (20 jobs) is reachable this way;
//  ?page=2 returns page 1 again (checked live).
//
//  Salaries are quoted per MONTH; stored annual (x12) to match other portals.
// ─────────────────────────────────────────────────────────────────────────────

import { Logger } from '../util';
import { PortalAdapter, SearchParams } from './types';
import { getPreferDirect } from '../scraper/http';

// GitHub's IPs get HTTP 403 from WorkIndia; it works only through the proxy
// (or from an Indian home connection). With the proxy down it spent its whole
// 15-minute budget on 403s every night (Dec 4-7). After a few refusals that
// the proxy could not get round, stop for the rest of the run.
const REFUSALS_BEFORE_GIVING_UP = 3;
let refusedInARow = 0;
let gaveUp: string | null = null;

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

const capitalize = (s: unknown) => (typeof s === 'string' && s
  ? s.replace(/\b\w/g, (c) => c.toUpperCase()) : null);

function routeData(html: string): { data?: Raw[] } | null {
  const m = html.match(/window\.__ROUTE_DATA__=(\{[\s\S]*?\});?\s*(?:window\.|<\/script>)/);
  if (!m) return null;
  try { return JSON.parse(m[1]); } catch { return null; }
}

export const workindia: PortalAdapter = {
  key: 'workindia',
  label: 'WorkIndia',
  engine: 'http',
  enabledByDefault: false,
  abortReason: () => gaveUp,
  async scrape(params: SearchParams, log: Logger) {
    if (gaveUp) return [];
    const city = citySlug(params.location);
    const url = `https://www.workindia.in/${slugify(params.query)}-jobs${city ? `-in-${city}` : ''}/`;
    const res = await getPreferDirect(url, { log, label: 'workindia' });
    if (res.status === 403 && !res.viaProxy) {
      if (++refusedInARow >= REFUSALS_BEFORE_GIVING_UP) {
        gaveUp = `refused (HTTP 403) ${refusedInARow} times in a row from this IP, and no working proxy — ` +
          'skipped for the rest of this run';
      }
    } else {
      refusedInARow = 0;
    }
    if (res.status !== 200) { log.warn(`workindia: HTTP ${res.status} for ${url}`); return []; }
    const rd = routeData(res.body);
    if (!rd) { log.warn(`workindia: no route data in ${url}`); return []; }
    // The JSON's `link` is null; the job's real URL is in the page's anchors,
    // which end in the job id: /jobs/hr_executive-scheme_140-indore-11805983/
    const hrefById = new Map<string, string>();
    for (const m of res.body.matchAll(/href="((?:https:\/\/www\.workindia\.in)?\/jobs\/[^"]*?-(\d+)\/?)"/g)) {
      hrefById.set(m[2], m[1]);
    }
    const out: Raw[] = [];
    for (const j of rd.data ?? []) {
      if (j.is_expired === true) continue;
      const link = (typeof j.link === 'string' && j.link) || hrefById.get(String(j.id)) || null;
      const contact = j.contact_detail as Raw | undefined;
      const monthly = (v: unknown) => (typeof v === 'number' && v > 0 ? v * 12 : undefined);
      out.push({
        ...j,
        title: j.profile_job_title,
        companyName: j.branch_company_name,
        location: [j.branch_location_name, capitalize(j.branch_location_city_name)].filter(Boolean).join(', ') || null,
        url: link ? (link.startsWith('http') ? link : `https://www.workindia.in${link}`) : null,
        postedAt: j.created_at,
        minimumSalary: monthly(j.min_salary),
        maximumSalary: monthly(j.max_salary),
        currencyCode: 'INR',
        experience: typeof j.job_experience === 'string' ? j.job_experience.replace(/_years?$/, ' years').replace(/_/g, '-') : null,
        description: j.profile_job_description ?? j.profile_short_description,
        recruiterPhone: contact?.contact_type === 'phone_no' && contact.contact != null ? String(contact.contact) : undefined,
      });
    }
    return out.slice(0, params.maxItems);
  },
};
