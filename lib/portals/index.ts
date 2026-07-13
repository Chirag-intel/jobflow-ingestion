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
//  ATS adapters cover "Company Career Pages" and "YC / AI startup" sources via
//  public JSON — no login, no anti-bot. Boards are configurable (atsBoards.ts).
//
//  Implemented, work only from a residential IP / with PROXY_URL (else 403):
//    • indeed    (browser, Cloudflare)  — enabled by default but 0 from cloud
//    • naukri    (browser, Akamai)      — needs proxy
//    • foundit   (browser, Akamai)      — needs proxy
//    • glassdoor (browser, bot-walled)  — needs proxy, often login-walled
//
//  Requested but NOT implemented — technically restricted (documented reasons):
//    • Wellfound (AngelList) — Cloudflare 403 to datacenter IPs + GraphQL needs
//      auth tokens. Feasible only via residential proxy + reverse-engineered API.
//    • Instahyre — 403 to datacenter IPs; job data is behind login.
//    • IIMJobs   — listings/contact gated behind login.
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

export const ALL_PORTALS: PortalAdapter[] = [
  linkedin, greenhouse, lever, ashby,   // HTTP, cloud-reliable
  indeed, naukri, foundit, glassdoor,   // browser, proxy-dependent
];

export function selectPortals(): PortalAdapter[] {
  const requested = envList('PORTALS_ENABLED', []);
  if (requested.length) {
    return ALL_PORTALS.filter((p) => requested.includes(p.key));
  }
  return ALL_PORTALS.filter((p) => p.enabledByDefault);
}

export type { PortalAdapter, SearchParams } from './types';
