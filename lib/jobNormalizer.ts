// ─────────────────────────────────────────────────────────────────────────────
//  JobFlow Ingestion – Job Normalizer
//  Converts heterogeneous portal-adapter outputs into the canonical `jobs` row.
//
//  Strategy: every portal names fields differently ("title" / "jobTitle" /
//  "positionName" …) and changes markup without notice. So we use a
//  candidate-key picker plus per-portal overrides, and always keep the
//  original payload in `raw` so rows can be re-mapped later without re-scraping.
// ─────────────────────────────────────────────────────────────────────────────

export interface NormalizedJob {
  job_id: string | null;
  source_portal: string;
  job_url: string;
  company_name: string | null;
  company_website: string | null;
  industry: string | null;
  company_size: string | null;
  job_title: string | null;
  employment_type: string | null;
  experience_min: number | null;
  experience_max: number | null;
  location: string | null;
  remote_type: 'onsite' | 'remote' | 'hybrid' | 'unknown';
  salary_min: number | null;
  salary_max: number | null;
  salary_currency: string | null;
  posted_date: string | null;   // YYYY-MM-DD
  expiry_date: string | null;   // YYYY-MM-DD
  job_description: string | null;
  skills: string[];
  education: string | null;
  recruiter_name: string | null;
  recruiter_email: string | null;
  recruiter_linkedin: string | null;
  application_link: string | null;
  status: 'active';
  last_checked_at: string;
  raw: unknown;
}

type Raw = Record<string, unknown>;

// ── Field picking ────────────────────────────────────────────────────────────

function pick(raw: Raw, keys: string[]): string | null {
  for (const key of keys) {
    const v = raw[key];
    if (typeof v === 'string' && v.trim()) return v.trim();
    if (typeof v === 'number') return String(v);
  }
  return null;
}

function pickNested(raw: Raw, paths: string[][]): string | null {
  for (const path of paths) {
    let cur: unknown = raw;
    for (const seg of path) {
      if (cur && typeof cur === 'object') cur = (cur as Raw)[seg];
      else { cur = undefined; break; }
    }
    if (typeof cur === 'string' && cur.trim()) return cur.trim();
  }
  return null;
}

// ── URL canonicalisation (critical: this is the dedup key) ──────────────────

const TRACKING_PARAMS = /^(utm_|ref$|refid$|trk$|trackingid$|cmpid$|src$|sid$|gclid$|fbclid$|mkt_tok$)/i;

export function canonicalizeUrl(url: string): string | null {
  try {
    const u = new URL(url.trim());
    if (!/^https?:$/.test(u.protocol)) return null;
    u.hash = '';
    u.hostname = u.hostname.toLowerCase();
    const keep = new URLSearchParams();
    u.searchParams.forEach((v, k) => {
      if (!TRACKING_PARAMS.test(k)) keep.append(k, v);
    });
    u.search = keep.toString() ? `?${keep.toString()}` : '';
    // Trailing slash normalisation (but keep root "/")
    if (u.pathname.length > 1 && u.pathname.endsWith('/')) {
      u.pathname = u.pathname.slice(0, -1);
    }
    return u.toString();
  } catch {
    return null;
  }
}

// ── Salary parsing (Indian formats first-class) ──────────────────────────────

interface ParsedSalary {
  min: number | null;
  max: number | null;
  currency: string | null;
}

export function parseSalary(input: unknown): ParsedSalary {
  const none: ParsedSalary = { min: null, max: null, currency: null };
  if (typeof input === 'number') return { min: input, max: input, currency: null };
  if (typeof input !== 'string' || !input.trim()) return none;
  const text = input.trim();

  if (/not disclosed|confidential|competitive/i.test(text)) return none;

  const currency =
    /₹|inr|rs\.?|lpa|lakh|lac|crore|p\.a\./i.test(text) ? 'INR'
    : /\$|usd/i.test(text) ? 'USD'
    : null;

  // Multiplier from Indian units: "10-15 LPA", "12 Lacs", "1.2 Cr"
  let multiplier = 1;
  if (/lpa|lakh|lacs?\b|lac\b/i.test(text)) multiplier = 100_000;
  else if (/crore|cr\b/i.test(text)) multiplier = 10_000_000;
  else if (/\b(\d+(\.\d+)?)\s*k\b/i.test(text)) multiplier = 1_000;

  // Grab up to two numbers, tolerating Indian comma grouping (10,00,000)
  const nums = (text.match(/\d[\d,]*(\.\d+)?/g) || [])
    .map((n) => parseFloat(n.replace(/,/g, '')))
    .filter((n) => Number.isFinite(n) && n > 0);

  if (nums.length === 0) return none;

  let [min, max] = nums.length >= 2 ? [nums[0], nums[1]] : [nums[0], nums[0]];
  // Only apply the unit multiplier to "small" numbers ("10 LPA" → 10, but
  // "10,00,000 P.A." is already absolute)
  if (min < 1000) min *= multiplier;
  if (max < 1000) max *= multiplier;
  if (min > max) [min, max] = [max, min];

  return { min, max, currency };
}

// ── Experience parsing ───────────────────────────────────────────────────────

export function parseExperience(input: unknown): { min: number | null; max: number | null } {
  if (typeof input === 'number') return { min: input, max: input };
  if (typeof input !== 'string' || !input.trim()) return { min: null, max: null };
  const text = input.trim();

  if (/fresher|entry.?level/i.test(text)) return { min: 0, max: 1 };

  const range = text.match(/(\d+(?:\.\d+)?)\s*[-–to]+\s*(\d+(?:\.\d+)?)/i);
  if (range) return { min: parseFloat(range[1]), max: parseFloat(range[2]) };

  const plus = text.match(/(\d+(?:\.\d+)?)\s*\+/);
  if (plus) return { min: parseFloat(plus[1]), max: null };

  const single = text.match(/(\d+(?:\.\d+)?)/);
  if (single) return { min: parseFloat(single[1]), max: parseFloat(single[1]) };

  return { min: null, max: null };
}

// ── Posted-date parsing ──────────────────────────────────────────────────────

function toDateString(d: Date): string | null {
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
}

export function parsePostedDate(input: unknown): string | null {
  if (input == null) return null;

  if (typeof input === 'number') {
    // epoch seconds or ms
    return toDateString(new Date(input > 1e12 ? input : input * 1000));
  }
  if (typeof input !== 'string' || !input.trim()) return null;
  const text = input.trim();

  // Relative formats first — "3 days ago", "today", "just now", "30+ days ago"
  if (/just now|today|few (hours|mins?|minutes?)|hours? ago|mins? ago/i.test(text)) {
    return toDateString(new Date());
  }
  if (/yesterday/i.test(text)) {
    return toDateString(new Date(Date.now() - 86_400_000));
  }
  const rel = text.match(/(\d+)\+?\s*(day|week|month)s?\s*ago/i);
  if (rel) {
    const n = parseInt(rel[1], 10);
    const unitMs = rel[2].toLowerCase() === 'day' ? 86_400_000
      : rel[2].toLowerCase() === 'week' ? 7 * 86_400_000
      : 30 * 86_400_000;
    return toDateString(new Date(Date.now() - n * unitMs));
  }

  // Absolute — ISO or anything Date can parse
  const parsed = new Date(text);
  if (!Number.isNaN(parsed.getTime()) && parsed.getFullYear() > 2000) {
    return toDateString(parsed);
  }
  return null;
}

// ── Skills ───────────────────────────────────────────────────────────────────

function extractSkills(raw: Raw): string[] {
  const candidates = [raw.skills, raw.keySkills, raw.requiredSkills, raw.tagsAndSkills, raw.tags];
  for (const c of candidates) {
    if (Array.isArray(c)) {
      return c.map((s) => String(typeof s === 'object' && s !== null ? (s as Raw).name ?? '' : s).trim())
        .filter(Boolean)
        .slice(0, 50);
    }
    if (typeof c === 'string' && c.trim()) {
      return c.split(/[,;|]/).map((s) => s.trim()).filter(Boolean).slice(0, 50);
    }
  }
  return [];
}

// ── Remote detection ─────────────────────────────────────────────────────────

function detectRemoteType(raw: Raw, location: string | null): NormalizedJob['remote_type'] {
  const explicit = pick(raw, ['remoteType', 'workplaceType', 'workMode', 'jobWorkMode']);
  const haystack = `${explicit ?? ''} ${location ?? ''} ${pick(raw, ['employmentType', 'jobType', 'type']) ?? ''}`.toLowerCase();
  if (/hybrid/.test(haystack)) return 'hybrid';
  if (/remote|work from home|wfh/.test(haystack)) return 'remote';
  if (/on.?site|in.?office|onsite/.test(haystack)) return 'onsite';
  return 'unknown';
}

// ── Main normalizer ──────────────────────────────────────────────────────────

const MAX_DESCRIPTION_CHARS = 20_000;

/**
 * Normalize one raw actor item into a `jobs` row. Returns null when the item
 * has no usable URL — a job we can't dedupe or status-check is worthless.
 */
export function normalizeJob(rawItem: unknown, sourcePortal: string): NormalizedJob | null {
  if (!rawItem || typeof rawItem !== 'object') return null;
  const raw = rawItem as Raw;

  const rawUrl = pick(raw, ['url', 'jobUrl', 'link', 'jobLink', 'jdURL', 'jd_url', 'detailsUrl', 'applyUrl', 'applyLink']);
  const jobUrl = rawUrl ? canonicalizeUrl(rawUrl) : null;
  if (!jobUrl) return null;

  const location = pick(raw, ['location', 'jobLocation', 'city', 'placeOfWork', 'formattedLocation'])
    ?? pickNested(raw, [['placeholders', 'location'], ['company', 'location']]);

  const salary = parseSalary(
    raw.salary ?? raw.salaryRange ?? raw.compensation ?? raw.salaryDetail
      ?? pickNested(raw, [['placeholders', 'salary']])
  );
  const experience = parseExperience(
    raw.experience ?? raw.requiredExperience ?? raw.exp ?? raw.experienceText
      ?? pickNested(raw, [['placeholders', 'experience']])
  );
  // Actors that expose numeric min/max directly win over parsed text
  const expMinRaw = raw.minimumExperience ?? raw.experienceMin ?? raw.minExp;
  const expMaxRaw = raw.maximumExperience ?? raw.experienceMax ?? raw.maxExp;
  const experienceMin = typeof expMinRaw === 'number' ? expMinRaw : experience.min;
  const experienceMax = typeof expMaxRaw === 'number' ? expMaxRaw : experience.max;

  const description = pick(raw, ['description', 'jobDescription', 'jobDescriptionText', 'details', 'descriptionText', 'descriptionHtml']);
  const applyLink = pick(raw, ['applyUrl', 'applyLink', 'externalApplyLink', 'applicationUrl']);

  return {
    job_id: pick(raw, ['id', 'jobId', 'job_id', 'jobKey', 'jobPostingId']),
    source_portal: sourcePortal,
    job_url: jobUrl,
    company_name: pick(raw, ['company', 'companyName', 'employer', 'employerName', 'organization'])
      ?? pickNested(raw, [['company', 'name'], ['companyDetails', 'name']]),
    company_website: pick(raw, ['companyWebsite', 'companyUrl', 'employerWebsite'])
      ?? pickNested(raw, [['company', 'website'], ['companyDetails', 'url']]),
    industry: pick(raw, ['industry', 'industryName', 'sector'])
      ?? pickNested(raw, [['company', 'industry']]),
    company_size: pick(raw, ['companySize', 'employeeCount', 'staffCount'])
      ?? pickNested(raw, [['company', 'size'], ['companyDetails', 'employeesRange']]),
    job_title: pick(raw, ['title', 'jobTitle', 'positionName', 'position', 'name', 'designation']),
    employment_type: pick(raw, ['employmentType', 'jobType', 'type', 'contractType']),
    experience_min: experienceMin,
    experience_max: experienceMax,
    location,
    remote_type: detectRemoteType(raw, location),
    salary_min: salary.min,
    salary_max: salary.max,
    salary_currency: salary.currency,
    posted_date: parsePostedDate(
      raw.postedAt ?? raw.postedDate ?? raw.datePosted ?? raw.date ?? raw.listedAt
        ?? raw.createdDate ?? raw.footerPlaceholderLabel
        ?? pickNested(raw, [['placeholders', 'postedDate']])
    ),
    expiry_date: parsePostedDate(raw.expiryDate ?? raw.validThrough ?? raw.expireAt ?? null),
    job_description: description ? description.slice(0, MAX_DESCRIPTION_CHARS) : null,
    skills: extractSkills(raw),
    education: pick(raw, ['education', 'educationRequirement', 'qualification', 'qualifications']),
    recruiter_name: pick(raw, ['recruiterName', 'posterName', 'hiringManager'])
      ?? pickNested(raw, [['recruiter', 'name'], ['poster', 'name']]),
    recruiter_email: pick(raw, ['recruiterEmail', 'contactEmail'])
      ?? pickNested(raw, [['recruiter', 'email']]),
    recruiter_linkedin: pick(raw, ['recruiterLinkedin', 'recruiterProfileUrl', 'posterProfileUrl'])
      ?? pickNested(raw, [['recruiter', 'linkedinUrl'], ['poster', 'profileUrl']]),
    application_link: applyLink ? canonicalizeUrl(applyLink) : null,
    status: 'active',
    last_checked_at: new Date().toISOString(),
    raw,
  };
}

/** Dedupe a batch by job_url, keeping the first occurrence. */
export function dedupeByUrl(jobs: NormalizedJob[]): NormalizedJob[] {
  const seen = new Set<string>();
  return jobs.filter((j) => {
    if (seen.has(j.job_url)) return false;
    seen.add(j.job_url);
    return true;
  });
}

/** True when posted_date is within `days`, or unknown (kept — dedup protects us). */
export function withinLookback(job: NormalizedJob, days: number): boolean {
  if (!job.posted_date) return true;
  const cutoff = Date.now() - days * 86_400_000;
  return new Date(job.posted_date).getTime() >= cutoff;
}
