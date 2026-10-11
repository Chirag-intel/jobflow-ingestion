// ─────────────────────────────────────────────────────────────────────────────
//  ATS board registry — the companies whose public career-page APIs we pull.
//
//  These are the "Company Career Pages" + "YC / AI startup" sources. Each ATS
//  (Greenhouse, Lever, Ashby) exposes a PUBLIC JSON endpoint per company board,
//  keyed by a short token. No login, no anti-bot — reliable from any IP incl.
//  GitHub Actions. A wrong/expired token just 404s and is skipped.
//
//  Add your own targets here or via env (comma-separated), no code change:
//    ATS_GREENHOUSE_BOARDS=postman,druva,acme
//    ATS_LEVER_BOARDS=company1,company2
//    ATS_ASHBY_BOARDS=openai,sarvam,yourstartup
//
//  Tokens below were live-verified where marked ✓; others are best-effort and
//  skipped if dead. Curate toward India-hiring / AI companies for best yield.
// ─────────────────────────────────────────────────────────────────────────────

import { envList } from '../util';

// Tokens marked ✓ were live-verified. Unmarked ones are best-effort and simply
// 404-skip if inactive. Curate toward India-hiring / AI companies for yield.
export const DEFAULT_ATS_BOARDS = {
  greenhouse: [
    'phonepe',       // ✓ Indian
    'groww',         // ✓ Indian
    'postman',       // ✓ Indian-founded
    'druva',         // ✓
    'inmobi',        // ✓ Indian — 72 open roles at time of adding
    'slice',         // ✓ Indian fintech — 25 open roles
    'gitlab', 'figma', 'databricks', 'dropbox', 'discord', 'coinbase',
    'brex', 'benchling', 'samsara', 'mongodb', 'hashicorp',
  ],
  lever: [
    'cred',          // ✓ Indian
    'meesho',        // ✓ Indian
    'metabase',      // ✓
    'ableserve',     // ✓ ABM Industries — found via career-page classification (Fortune 500 list)
    'plaid', 'nubank', 'attentive', 'netflix',
  ],
  ashby: [
    'sarvam',        // ✓ Indian AI
    'atlan',         // ✓ Indian
    'openai',        // ✓ AI
    'cohere',        // ✓ AI
    'ramp',          // ✓
    'deel',          // ✓
    'notion',        // ✓
    'linear',        // ✓
    'vercel',        // ✓
    'loom',          // ✓
    'composio',      // ✓ Indian AI tooling — 30 open roles at time of adding
    'skyflow',       // ✓ 12 open roles
    'nirvana',       // ✓ 9 open roles
    'stable',        // ✓ 7 open roles
    'anthropic', 'perplexity', 'mistral', 'huggingface',
    'scale', 'together', 'glean', 'harvey', 'runway', 'krutrim',
  ],
} as const;

export type AtsProvider = keyof typeof DEFAULT_ATS_BOARDS;

/** Board tokens for a provider: env override wins, else the curated defaults. */
export function boardsFor(provider: AtsProvider): string[] {
  const envKey = `ATS_${provider.toUpperCase()}_BOARDS`;
  const fromEnv = envList(envKey, []);
  return fromEnv.length ? fromEnv : [...DEFAULT_ATS_BOARDS[provider]];
}
