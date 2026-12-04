// ─────────────────────────────────────────────────────────────────────────────
//  Portal registry.
//
//  Status is from live testing (no proxy, Indian-facing endpoints):
//
//  Enabled by default — reliable from any IP incl. GitHub Actions:
//    • linkedin   (HTTP, guest jobs API)          ✅ primary; has descriptions
//    • greenhouse (HTTP, public board API)         ✅ company career pages
//    • lever      (HTTP, public board API)         ✅ company career pages
//    • ashby      (HTTP, public board API)         ✅ AI / YC startups
//    • workday    (HTTP, public CxS API)           ✅ Fortune 500 / India Top
//      250 career pages that run on Workday — ~97 of the 750 companies in
//      data/*.xlsx, detected by `npm run jobs:classify-career-pages` into
//      data/career-pages.json. See lib/portals/workday.ts + docs/career-pages.md.
//    • oraclecloud (HTTP, public Fusion Recruiting Cloud REST API) ✅ ~28
//      companies (JPMorgan, Kroger, Texas Instruments, …) — some of the
//      largest single-tenant job inventories of any source (JPMorgan alone:
//      7,400+ open reqs). See lib/portals/oraclecloud.ts.
//  ATS adapters cover "Company Career Pages" and "YC / AI startup" sources via
//  public JSON — no login, no anti-bot. Boards are configurable (atsBoards.ts).
//
//  Implemented, work only from a residential IP / with PROXY_URL (else 403):
//    • indeed    (browser, Cloudflare)  — enabled by default but 0 from cloud
//    • naukri    (browser, Akamai)      — needs proxy
//    • foundit   (browser, Akamai)      — needs proxy
//    • glassdoor (browser, bot-walled)  — needs proxy, often login-walled
//
//  Career pages NOT yet implemented (detected, Tier B — see docs/career-pages.md
//  for counts and why): iCIMS, SuccessFactors, Taleo (legacy, pre-Oracle-Cloud),
//  Phenom People, Eightfold, SmartRecruiters, Avature. ~59% of the 750
//  companies run a fully custom portal, are bot-blocked, or the source link is
//  dead — those are documented as not-scrapeable, same treatment as below.
//
//  Requested but NOT implemented — technically restricted (documented reasons):
//    • Wellfound (AngelList) — Cloudflare 403 to datacenter IPs + GraphQL needs
//      auth tokens. Feasible only via residential proxy + reverse-engineered API.
//    • Instahyre — 403 to datacenter IPs; job data is behind login.
//    • IIMJobs   — NOT login-gated after all: public JSON feed, see iimjobs.ts.
//    • Cutshort  — page loads (200) but job data loads via authenticated API;
//      public HTML has no listings. Login-gated.
//    • Hirist    — Next.js SPA; some data in __NEXT_DATA__ but search results
//      come from an internal API. Partial-feasible; deferred (low yield vs effort).
//    • Freshersworld — scrapeable (static HTML) BUT inventory is fresher/entry-
//      level, which does NOT match our target senior/AI roles. Excluded by design.
//    • YC "Work at a Startup" — requires login. COVERED INDIRECTLY: most YC/AI
//      startups post on Ashby/Greenhouse/Lever, which we pull. Add their board
//      tokens to atsBoards.ts.
//  We deliberately don't automate portal logins (ToS + account-ban + legal risk).
//
//  Selection precedence: PORTALS_ENABLED env csv → each adapter's
//  enabledByDefault flag.
// ─────────────────────────────────────────────────────────────────────────────

import { envList } from '../util';
import { PortalAdapter } from './types';
import { linkedin } from './linkedin';
import { naukri } from './naukri';
import { indeed } from './indeed';
import { foundit } from './foundit';
import { glassdoor } from './glassdoor';
import { greenhouse, lever, ashby } from './ats';
import { workday } from './workday';
import { oraclecloud } from './oraclecloud';
import { shine } from './shine';
import { workindia } from './workindia';
import { iimjobs } from './iimjobs';

// Run order is the order below (selectPortals keeps it).
export const ALL_PORTALS: PortalAdapter[] = [
  greenhouse, lever, ashby, workday, oraclecloud,              // HTTP, cloud-reliable
  shine, workindia, iimjobs,                                   // HTTP; proxy only if a site blocks us
  // Browser + proxy, in value order (jobs per MB measured 13.4 / 3.5 / 0.45):
  // if the proxy credit runs out mid-run, the best portal has already run.
  naukri, indeed, foundit, glassdoor,
  // LinkedIn LAST. The status check, which runs just before the scrape, sends
  // LinkedIn ~6,000 requests from the same GitHub IP; running the LinkedIn
  // search straight after it drew a 429 on its first pages (Dec 4: "list
  // start=20: got 429"). Going last gives LinkedIn's rate window ~2 hours to
  // reset. It does not use the proxy, so the credit-order rule above is unaffected.
  linkedin,
];

export function selectPortals(): PortalAdapter[] {
  const requested = envList('PORTALS_ENABLED', []);
  if (requested.length) {
    return ALL_PORTALS.filter((p) => requested.includes(p.key));
  }
  return ALL_PORTALS.filter((p) => p.enabledByDefault);
}

export type { PortalAdapter, SearchParams } from './types';
