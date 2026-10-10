// ─────────────────────────────────────────────────────────────────────────────
//  Career-page classifier — ONE-TIME / maintenance script, NOT part of the
//  daily pipeline (not in `jobs:pipeline`, no cron entry touches it).
//
//  Reads the two source spreadsheets in data/ (Fortune 500 + top 250 Indian
//  companies, each: company, corporate website, career page URL) and, for each
//  career page URL, does a single lightweight HTTP GET (redirects followed) to
//  detect which recruiting platform sits behind it — Workday, Greenhouse,
//  Lever, Ashby (Tier A — we already have or are adding adapters for these),
//  a handful of other recognized platforms (Tier B — detected but no adapter
//  yet), or unknown/custom/unreachable (not scrapeable, documented as such).
//
//  Output: data/career-pages.json — the input to lib/portals/workday.ts and
//  to the manual review that feeds new tokens into lib/portals/atsBoards.ts.
//  Re-run this occasionally (companies migrate ATS platforms, links rot):
//    npm run jobs:classify-career-pages
//
//  Deliberately NOT using lib/scraper/http.ts's httpGet here: that helper
//  retries 3x with backoff per request, which is the right behavior for the
//  daily pipeline but would make classifying 750 mostly-unreachable/blocked
//  URLs unreasonably slow. A classification miss just gets picked up on the
//  next re-run — no retry needed.
// ─────────────────────────────────────────────────────────────────────────────

import * as fs from 'fs';
import * as path from 'path';
import * as XLSX from 'xlsx';
import { createLogger, pLimit } from '../lib/util';
import { randomUserAgent } from '../lib/scraper/http';
import { proxyInit, closeProxy } from '../lib/scraper/proxy';

const log = createLogger('classify-career-pages');

const DATA_DIR = path.resolve(__dirname, '..', 'data');
const OUTPUT_FILE = path.join(DATA_DIR, 'career-pages.json');
const SOURCES: { file: string; sheet: string; sourceList: string }[] = [
  { file: 'fortune500-career-pages.xlsx', sheet: 'Fortune 1000 (1-500)', sourceList: 'fortune500' },
  { file: 'india-top250-career-pages.xlsx', sheet: 'Top Indian Companies (1-250)', sourceList: 'india250' },
];

const TIMEOUT_MS = 8_000;
const CONCURRENCY = 15;

export type Platform =
  | 'workday' | 'greenhouse' | 'lever' | 'ashby'                                    // Tier A — implemented
  | 'icims' | 'successfactors' | 'smartrecruiters' | 'phenompeople' | 'eightfold'    // Tier B — detected only
  | 'avature' | 'oraclecloud' | 'taleo' | 'jobvite' | 'workable'
  | 'unknown_custom' | 'unreachable';                                                // not scrapeable

export interface CareerPageEntry {
  company: string;
  sourceList: string;
  careerUrl: string;
  finalUrl: string | null;
  platform: Platform;
  workdayTenant?: string;
  workdayHost?: string;
  workdaySite?: string;
  boardToken?: string;
  oracleHost?: string;         // real *.oraclecloud.com backend host (vanity domains proxy to this)
  oracleSiteNumber?: string;   // "CX_1001" / "CX_2001" / bare "CX" — format varies per tenant
  checkedAt: string;
}

interface RawRow { company: string; careerUrl: string; sourceList: string }

function readRows(): RawRow[] {
  const rows: RawRow[] = [];
  for (const src of SOURCES) {
    const wb = XLSX.readFile(path.join(DATA_DIR, src.file));
    const ws = wb.Sheets[src.sheet];
    if (!ws) throw new Error(`sheet '${src.sheet}' not found in ${src.file}`);
    const data = XLSX.utils.sheet_to_json<Record<string, unknown>>(ws, { defval: null });
    for (const r of data) {
      const company = String(r['Company'] ?? '').trim();
      const careerUrl = String(r['Career Page URL'] ?? '').trim();
      if (company && careerUrl && /^https?:\/\//i.test(careerUrl)) {
        rows.push({ company, careerUrl, sourceList: src.sourceList });
      }
    }
  }
  return rows;
}

// Platform signatures: [platform, regex capturing the identifier(s) we need]
//
// Workday: some tenants (e.g. Comcast) prefix the site with a locale segment —
// tenant.wd5.myworkdayjobs.com/en-US/Comcast_Careers — where "en-US" is a UI
// locale, not part of the CxS API's {site} path. Capture up to two path
// segments and drop a leading locale code (xx-XX) so we resolve to the real
// site ("Comcast_Careers"), not the locale ("en-US" → 404 at scrape time).
const WORKDAY_RE = /([a-z0-9-]+)\.(wd\d+)\.myworkdayjobs\.com\/([a-zA-Z0-9_-]+)(?:\/([a-zA-Z0-9_-]+))?/i;
const LOCALE_SEGMENT_RE = /^[a-z]{2}-[A-Z]{2}$/;

function resolveWorkdaySite(seg1: string, seg2: string | undefined): string {
  if (seg2 && LOCALE_SEGMENT_RE.test(seg1)) return seg2;   // "en-US/Comcast_Careers" → "Comcast_Careers"
  return seg1;
}
const GREENHOUSE_RE = /(?:job-boards|boards)\.greenhouse\.io\/([a-zA-Z0-9_-]+)/i;
const LEVER_RE = /jobs\.lever\.co\/([a-zA-Z0-9_-]+)/i;
const ASHBY_RE = /jobs\.ashbyhq\.com\/([a-zA-Z0-9_-]+)/i;

// Oracle Fusion Recruiting Cloud: the marketing URL is often a vanity domain
// (krogerfamilycareers.com) that proxies to a real *.oraclecloud.com backend —
// the vanity domain itself does NOT serve the REST API. Host format also
// varies: tenant.fa.oraclecloud.com (JPMorgan) vs tenant.fa.REGION.oraclecloud.com
// (Kroger: edbz.fa.us2.oraclecloud.com). Site number format varies too
// (CX_1001 / CX_2001 / bare CX). We require BOTH host and site number to be
// found before treating a company as usable — same "skip and document"
// discipline as everywhere else when a pattern doesn't resolve cleanly.
const ORACLE_HOST_RE = /([a-z0-9-]+\.fa(?:\.[a-z0-9]+)?\.oraclecloud\.com)/i;
const ORACLE_SITE_RE = /\/sites\/([A-Za-z0-9_]+)/i;

const TIER_B_SIGNATURES: [Platform, RegExp][] = [
  ['icims', /icims\.com/i],
  ['successfactors', /successfactors\.com/i],
  ['smartrecruiters', /smartrecruiters\.com/i],
  ['phenompeople', /phenompeople\.com/i],
  ['eightfold', /eightfold\.ai/i],
  ['avature', /avature\.net/i],
  ['taleo', /taleo\.net/i],
  ['jobvite', /jobvite\.com/i],
  ['workable', /workable\.com/i],
];

function detectPlatform(finalUrl: string, html: string): Omit<CareerPageEntry, 'company' | 'sourceList' | 'careerUrl' | 'checkedAt'> {
  const haystack = `${finalUrl}\n${html}`;

  const wd = haystack.match(WORKDAY_RE);
  if (wd) {
    return {
      finalUrl, platform: 'workday', workdayTenant: wd[1], workdayHost: wd[2],
      workdaySite: resolveWorkdaySite(wd[3], wd[4]),
    };
  }

  const gh = haystack.match(GREENHOUSE_RE);
  if (gh) return { finalUrl, platform: 'greenhouse', boardToken: gh[1] };

  const lv = haystack.match(LEVER_RE);
  if (lv) return { finalUrl, platform: 'lever', boardToken: lv[1] };

  const ab = haystack.match(ASHBY_RE);
  if (ab) return { finalUrl, platform: 'ashby', boardToken: ab[1] };

  // Oracle Cloud signature present but couldn't resolve both host + site
  // (e.g. host only shows up after a client-side redirect this GET didn't
  // follow) falls through to unknown_custom below — recorded, not silently
  // dropped, but the adapter has nothing usable to call.
  const oracleHost = haystack.match(ORACLE_HOST_RE);
  const oracleSite = haystack.match(ORACLE_SITE_RE);
  if (oracleHost && oracleSite) {
    return { finalUrl, platform: 'oraclecloud', oracleHost: oracleHost[1], oracleSiteNumber: oracleSite[1] };
  }

  for (const [platform, re] of TIER_B_SIGNATURES) {
    if (re.test(haystack)) return { finalUrl, platform };
  }

  return { finalUrl, platform: 'unknown_custom' };
}

async function classifyOne(row: RawRow): Promise<CareerPageEntry> {
  const checkedAt = new Date().toISOString();
  try {
    const res = await fetch(row.careerUrl, {
      ...proxyInit(row.careerUrl),
      headers: { 'User-Agent': randomUserAgent(), 'Accept': 'text/html,*/*' },
      redirect: 'follow',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const html = (await res.text()).slice(0, 500_000);
    const detected = detectPlatform(res.url, html);
    return { company: row.company, sourceList: row.sourceList, careerUrl: row.careerUrl, checkedAt, ...detected };
  } catch {
    return {
      company: row.company, sourceList: row.sourceList, careerUrl: row.careerUrl,
      finalUrl: null, platform: 'unreachable', checkedAt,
    };
  }
}

async function main(): Promise<void> {
  const rows = readRows();
  log.info(`classifying ${rows.length} career-page URLs (concurrency ${CONCURRENCY})...`);

  const limit = pLimit(CONCURRENCY);
  let done = 0;
  const results = await Promise.all(rows.map((row) => limit(async () => {
    const r = await classifyOne(row);
    done++;
    if (done % 100 === 0) log.info(`progress: ${done}/${rows.length}`);
    return r;
  })));

  fs.writeFileSync(OUTPUT_FILE, JSON.stringify(results, null, 2));

  const counts = new Map<string, number>();
  for (const r of results) counts.set(r.platform, (counts.get(r.platform) ?? 0) + 1);
  log.info(`wrote ${results.length} entries to ${path.relative(process.cwd(), OUTPUT_FILE)}`);
  console.table([...counts.entries()].sort((a, b) => b[1] - a[1]).map(([platform, count]) => ({ platform, count })));

  const workday = results.filter((r) => r.platform === 'workday');
  log.info(`Workday tenants found: ${workday.length}`);

  const newBoards = results.filter((r) => ['greenhouse', 'lever', 'ashby'].includes(r.platform));
  if (newBoards.length) {
    log.info(`Found ${newBoards.length} companies on Greenhouse/Lever/Ashby — review for atsBoards.ts:`);
    for (const b of newBoards) log.info(`  ${b.platform}: ${b.boardToken}  (${b.company})`);
  }
}

if (require.main === module) {
  // closeProxy() on BOTH paths: its keep-alive sockets are active handles that
  // otherwise keep Node running after the work is done (see lib/scraper/proxy.ts).
  main()
    .then(() => closeProxy())
    .catch(async (err) => {
      log.error(`fatal: ${err.message}`);
      await closeProxy();
      process.exit(1);
    });
}
