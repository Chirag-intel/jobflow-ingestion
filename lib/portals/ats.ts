// ─────────────────────────────────────────────────────────────────────────────
//  ATS adapters — Greenhouse / Lever / Ashby public job-board APIs.
//
//  One PortalAdapter per provider; each iterates its board list (lib/portals/
//  atsBoards.ts), fetches every board's public JSON, maps to a common raw shape
//  the normalizer understands, and keeps only India-relevant or remote roles
//  (these boards are global; role filtering happens later, centrally).
//
//  Reliable from any IP (public JSON, no anti-bot). A dead board token 404s and
//  is skipped without failing the portal.
// ─────────────────────────────────────────────────────────────────────────────

import { Logger, jitter, pLimit } from '../util';
import { httpGet } from '../scraper/http';
import { PortalAdapter, SearchParams } from './types';
import { AtsProvider, boardsFor } from './atsBoards';

type Raw = Record<string, unknown>;

// India cities, or a GENERIC remote/anywhere phrase (not a foreign HQ). We rely
// on the location string only: an Ashby job flagged isRemote but located
// "New York, NY (HQ)" is US-remote and gets dropped — we don't want to flood
// the India dataset with US-only roles. Users add India-specific boards to
// atsBoards.ts to raise yield.
const INDIA_RE = /\b(india|bengaluru|bangalore|mumbai|delhi|hyderabad|pune|chennai|kolkata|gurgaon|gurugram|noida|remote[\s-]*india|india[\s-]*remote)\b/i;
const GENERIC_REMOTE_RE = /^(remote|anywhere|worldwide|global|remote\s*-?\s*(global|worldwide|anywhere))\.?$/i;

function isRelevantLocation(location: string | null): boolean {
  if (!location) return true;               // unknown → keep; role filter still gates it
  const loc = location.trim();
  if (INDIA_RE.test(loc)) return true;      // India-based (incl. "Remote - India")
  if (GENERIC_REMOTE_RE.test(loc)) return true; // truly location-agnostic remote
  return false;                             // foreign city / foreign-remote → drop
}

const ATS_BODY_LIMIT = 40_000_000; // some boards (OpenAI) are ~11MB of JSON

function prettyCompany(token: string): string {
  return token.replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

// ── Per-provider fetch + map ─────────────────────────────────────────────────

async function fetchGreenhouse(token: string, log: Logger): Promise<Raw[]> {
  const res = await httpGet(
    `https://boards-api.greenhouse.io/v1/boards/${token}/jobs?content=true`,
    { log, label: `greenhouse ${token}`, maxBytes: ATS_BODY_LIMIT },
  );
  if (res.status !== 200) return [];
  const jobs = (JSON.parse(res.body).jobs ?? []) as Raw[];
  return jobs.map((j) => {
    const loc = (j.location as Raw)?.name as string | undefined;
    return {
      title: j.title,
      companyName: (j.company_name as string) || prettyCompany(token),
      location: loc ?? null,
      url: j.absolute_url,
      applyUrl: j.absolute_url,
      postedDate: j.updated_at ?? j.first_published,
      // Greenhouse content is HTML-escaped; normalizer strips tags for recruiter mining
      description: typeof j.content === 'string' ? decodeEntities(j.content) : null,
    };
  }).filter((j) => isRelevantLocation(j.location as string | null));
}

async function fetchLever(token: string, log: Logger): Promise<Raw[]> {
  const res = await httpGet(
    `https://api.lever.co/v0/postings/${token}?mode=json`,
    { log, label: `lever ${token}`, maxBytes: ATS_BODY_LIMIT },
  );
  if (res.status !== 200) return [];
  const jobs = JSON.parse(res.body) as Raw[];
  return jobs.map((j) => {
    const cats = (j.categories as Raw) ?? {};
    return {
      title: j.text,
      companyName: prettyCompany(token),
      location: (cats.location as string) ?? null,
      employmentType: cats.commitment,
      industry: cats.team,
      url: j.hostedUrl,
      applyUrl: j.applyUrl ?? j.hostedUrl,
      postedDate: typeof j.createdAt === 'number' ? j.createdAt : undefined,
      description: (j.descriptionPlain as string) ?? (j.description as string) ?? null,
    };
  }).filter((j) => isRelevantLocation(j.location as string | null));
}

async function fetchAshby(token: string, log: Logger): Promise<Raw[]> {
  const res = await httpGet(
    `https://api.ashbyhq.com/posting-api/job-board/${token}?includeCompensation=true`,
    { log, label: `ashby ${token}`, maxBytes: ATS_BODY_LIMIT },
  );
  if (res.status !== 200) return [];
  const jobs = (JSON.parse(res.body).jobs ?? []) as Raw[];
  return jobs.map((j) => ({
    title: j.title,
    companyName: prettyCompany(token),
    location: (j.location as string) ?? null,
    employmentType: j.employmentType,
    industry: j.department ?? j.team,
    remoteType: j.isRemote ? 'remote' : (j.workplaceType as string | undefined),
    url: j.jobUrl,
    applyUrl: j.applyUrl ?? j.jobUrl,
    postedDate: j.publishedAt,
    description: (j.descriptionPlain as string) ?? (j.descriptionHtml as string) ?? null,
  })).filter((j) => isRelevantLocation(j.location as string | null));
}

const FETCHERS: Record<AtsProvider, (token: string, log: Logger) => Promise<Raw[]>> = {
  greenhouse: fetchGreenhouse,
  lever: fetchLever,
  ashby: fetchAshby,
};

// Minimal HTML entity decode for Greenhouse content
function decodeEntities(s: string): string {
  return s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&#x27;/g, "'");
}

// ── Adapter factory ──────────────────────────────────────────────────────────

function makeAtsAdapter(provider: AtsProvider, label: string): PortalAdapter {
  return {
    key: provider,
    label,
    engine: 'http',
    enabledByDefault: true,
    usesQueries: false,   // board-driven: one pass returns everything
    async scrape(params: SearchParams, log: Logger) {
      const boards = boardsFor(provider);
      const fetcher = FETCHERS[provider];
      const limit = pLimit(3);   // gentle parallelism across boards
      let live = 0;

      const results = await Promise.all(boards.map((token) => limit(async () => {
        try {
          const jobs = await fetcher(token, log);
          if (jobs.length) live++;
          await jitter(200, 600);
          return jobs;
        } catch (err) {
          log.warn(`${provider}: board '${token}' failed: ${(err as Error).message}`);
          return [] as Raw[];
        }
      })));

      const all = results.flat();
      log.info(`${provider}: ${live}/${boards.length} boards live → ${all.length} India/remote jobs`);
      return all.slice(0, params.maxItems);
    },
  };
}

export const greenhouse = makeAtsAdapter('greenhouse', 'Greenhouse (company boards)');
export const lever = makeAtsAdapter('lever', 'Lever (company boards)');
export const ashby = makeAtsAdapter('ashby', 'Ashby (AI/startup boards)');
