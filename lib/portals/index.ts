// ─────────────────────────────────────────────────────────────────────────────
//  Portal registry.
//
//  Status is from live testing (July 2026, no proxy, Indian-facing endpoints):
//
//  Enabled by default — clear from a plain datacenter IP:
//    • linkedin  (HTTP, guest jobs API)     ✅ most reliable, has descriptions
//    • indeed    (browser, clears Cloudflare) ✅
//
//  Implemented but OFF by default — Akamai/bot-walled, return 403 without a
//  residential proxy. Set PROXY_URL, then enable via PORTALS_ENABLED:
//    • naukri    (browser, intercepts jobapi/v3/search)
//    • foundit   (browser, intercepts jobsearch)
//    • glassdoor (browser, Apollo cache — also often login-walled logged out)
//
//  Not implemented — gate essentially all data behind login:
//    • iimjobs, wellfound, cutshort. We deliberately don't automate logins
//      (ToS + account-ban + legal risk), so these are left as future
//      adapters. Add one by dropping a file here that implements
//      PortalAdapter and registering it below.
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

export const ALL_PORTALS: PortalAdapter[] = [linkedin, naukri, indeed, foundit, glassdoor];

export function selectPortals(): PortalAdapter[] {
  const requested = envList('PORTALS_ENABLED', []);
  if (requested.length) {
    return ALL_PORTALS.filter((p) => requested.includes(p.key));
  }
  return ALL_PORTALS.filter((p) => p.enabledByDefault);
}

export type { PortalAdapter, SearchParams } from './types';
