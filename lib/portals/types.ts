// ─────────────────────────────────────────────────────────────────────────────
//  Portal adapter contract. Each adapter scrapes one portal and returns RAW
//  job objects; lib/jobNormalizer.ts turns them into canonical rows. Adapters
//  never touch Supabase or Sheets — they only produce data.
// ─────────────────────────────────────────────────────────────────────────────

import { Logger } from '../util';

export interface SearchParams {
  query: string;
  location: string;
  lookbackDays: number;
  maxItems: number;
}

export type Engine = 'http' | 'browser';

export interface PortalAdapter {
  key: string;                 // 'linkedin' | 'naukri' | ...
  label: string;
  engine: Engine;              // which resource it consumes (docs/scheduling)
  enabledByDefault: boolean;
  /**
   * When false, the adapter ignores the search query and returns its whole
   * inventory in one call (e.g. ATS boards). The scraper then calls it ONCE
   * per run instead of once per query — avoids refetching the same boards for
   * every role query. Defaults to true (query-driven search portals).
   */
  usesQueries?: boolean;
  /** Returns raw job objects (any shape) — normalizer maps them. */
  scrape: (params: SearchParams, log: Logger) => Promise<Record<string, unknown>[]>;
}
