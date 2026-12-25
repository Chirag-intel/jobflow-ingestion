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
  recruiter_phone: string | null;
  recruiter_linkedin: string | null;
  recruiter_found: boolean;
  matched_role: string | null;   // set by scrape-jobs after role classification
  dedupe_fingerprint: string;    // company+title+city, normalized — cross-portal duplicate key
  application_link: string | null;
  status: 'active' | 'expired';
  // True when a search result alone is not proof the job is open (see
  // lib/portals/linkedin.ts). upsertJobs then keeps the row's existing status.
  // Never written to the database.
  status_unverified?: boolean;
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
      if (Array.isArray(cur)) {
        // Typed-entry arrays, e.g. Naukri's placeholders:
        // [{ type: 'location', label: 'Raipur' }, { type: 'salary', ... }]
        const hit = cur.find((e) => e && typeof e === 'object' && (e as Raw).type === seg) as Raw | undefined;
        cur = hit?.label;
      } else if (cur && typeof cur === 'object') cur = (cur as Raw)[seg];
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

// ── HTML → readable text ─────────────────────────────────────────────────────
//  Portal descriptions arrive as HTML (LinkedIn detail, Greenhouse content) or
//  plain text (Ashby descriptionPlain). This normalises both to clean,
//  line-broken text so the sheet never shows raw <div>/<span> markup.

const HTML_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  ndash: '–', mdash: '—', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“',
  hellip: '…', bull: '•', trade: '™', reg: '®', copy: '©',
};

function decodeEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&([a-z]+);/gi, (m, name) => HTML_ENTITIES[name.toLowerCase()] ?? m);
}

export function htmlToText(input: string): string {
  if (!input) return '';
  let t = input;
  t = t.replace(/<\s*(script|style)[^>]*>[\s\S]*?<\/\s*\1\s*>/gi, ' '); // drop script/style
  t = t.replace(/<\s*br\s*\/?>/gi, '\n');
  t = t.replace(/<\s*li[^>]*>/gi, '\n• ');
  t = t.replace(/<\/\s*(p|div|ul|ol|li|h[1-6]|tr|section|article)\s*>/gi, '\n');
  t = t.replace(/<[^>]+>/g, '');                    // strip remaining tags
  t = decodeEntities(t);
  t = t.replace(/\r/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return t;
}

// ── Recruiter extraction ─────────────────────────────────────────────────────
//  Reality check: logged-out LinkedIn does NOT expose the recruiter/hiring
//  team, and ATS APIs rarely name a person. So beyond any structured field a
//  portal hands us, we mine the job description for contact details — many
//  Indian postings say "share your CV at hr@co.com / +91 98xxxxxxx". We keep
//  strict patterns so we don't pull the company's generic support email.

interface RecruiterInfo {
  name: string | null;
  email: string | null;
  phone: string | null;
  linkedin: string | null;
}

const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
// Indian mobile: optional +91/0 prefix, then a 10-ish run of digits/spaces/hyphens.
// Loose on purpose — we validate each candidate to a real 10-digit mobile below.
const PHONE_RE = /(?:\+?91[\s-]?)?(?:0)?[6-9][\d\s-]{8,12}\d/g;
const LINKEDIN_PROFILE_RE = /https?:\/\/(?:[a-z]{2,3}\.)?linkedin\.com\/in\/[A-Za-z0-9%_-]+/gi;
// Trigger phrases (case-insensitive); the NAME itself is captured Title-Case
// from the original text so we don't grab lowercase filler like "us"/"me".
// Phrases that introduce a person: "please contact Priya Shah", "Recruiter
// ⏎⏎ Priya Shah", "Recruiter Info ⏎ Priya Shah". The name may start on the next
// line; NOT_A_NAME_WORD is what rejects "Contact Center ..." / "Contact Us".
const NAME_TRIGGER = /(posted by|contact person|hiring manager|point of contact|spoc|reach out to|(?:recruiter|contact)(?:\s+(?:name|info(?:rmation)?|details?))?)\s*[:\-–]?\s*/gi;
// 2-4 Title-Case words on ONE line (a line break ends the name: "Us\n\nIf").
const TITLECASE_NAME = /^((?:Mr|Ms|Mrs|Dr)\.?[ \t]+)?([A-Z][a-z]+(?:[ \t]+[A-Z][a-z]+){1,3})/;
// Trailing labels glued onto a real name ("Priya Shah Source", "... Talent").
const NAME_TRAILER = /(?:[ \t]+(?:Source|Talent|Division|Chief|Hiring|Location|Recruiter|Hr|Team|Job|Address))+$/;
// Words that mean the match is a phrase, team, company or job title, not a
// person. From an audit of 409 description-mined names (Dec 2026):
// "Qualcomm Careers", "Center Automation", "Our Accessibility Support",
// "Delivery Manager", "Individuals Or Businesses".
const NOT_A_NAME_WORD = new Set(`
  us our you your we what who with for between the to and in or of about at by on is are let
  team careers career recruiting recruitment recruiter services service center centre support
  accessibility details detail info information apply job jobs group technologies technology
  tech solutions ltd limited pvt inc llp india human resources talent acquisition attraction
  manager lead head delivery assistant engineer engineering software developer intern product
  project professional primary skills location remote experience candidate fresher employment
  type title salary package interview phone call contact person point follow get started home
  redirecting privacy policy pages other clients businesses individuals local dealers user users
  representative representatives company overview operations automation platforms performance
  transformation discussion exploratory capabilities system systems connect empower people
  leadership talk required excellent global technical hiring admin division city ventures
  medicine precision trust loop helix senior data embedded onboarded summary role offshore
  address whats department hr executive officer director partner consultant analyst specialist
  coordinator associate office desk mail email number name source
`.trim().split(/\s+/));
// Emails we never treat as a recruiter contact (generic inboxes)
const GENERIC_EMAIL = /^(info|support|contact|hello|admin|sales|careers?|jobs?|hr|noreply|no-reply|help|team|recruit(ing|ment)?)@/i;
// Inboxes that aren't a way to reach the recruiter, judged by the part before
// the @. Audit of 3,568 stored emails (Dec 2026): ~1,000 of the LinkedIn ones
// were disability/accommodation request inboxes (accommodations@,
// adastaffingsupport@), fraud-report and privacy addresses, and HR helpdesks.
// CV inboxes like hiring@ / talent@ / hr1@ are kept: they take applications.
const NON_RECRUITING_LOCAL = /accom+odat|disab|accessib|(^|[._-])ada([._-]|$)|eeo|equal.?opp|privacy|gdpr|(^|[._-])dpo([._-]|$)|data.?protect|adjustment|reasonable|no.?reply|do.?not.?reply|support|help.?desk|askhr|ask.?hr|hr.?help|hr.?ops|ethic|compliance|(^|[._-])legal([._-]|$)|fraud|scam|(^|[._-])security([._-]|$)|abuse|webmaster|(^|[._-])press([._-]|$)|(^|[._-])media([._-]|$)|investor|(^|[._-])ir([._-]|$)|benefit|payroll|grievance|whistle/i;
// The same, judged by the sentence the email sits in and the one before it
// ("If you require a reasonable accommodation ... contact x@", "report fraud
// to y@"). Only text BEFORE the email: a fraud notice after a real address
// ("send CV to priya@x.com. We never charge fees") must not drop it.
const NON_RECRUITING_CONTEXT = /accom+odat|disabilit|accessib|reasonable adjust|assistance with (the )?(application|applying)|privacy|personal data|data protection|fraud|scam|phishing|never (ask|charge|request)|not (ask|charge)|beware|impersonat|report (it|this|any)/i;
// Labels glued onto the address by the posting ("Email-priya@x.com").
const GLUED_LABEL = /^(?:e-?mail(?:[\s_-]?id)?|mail)[-:_]+/i;

/**
 * Up to two sentences (max 250 chars) of text leading up to `index`, cut at
 * any earlier email so one address's context ("for an accommodation contact
 * x@") doesn't carry over to the next ("... Apply at y@").
 */
function textBefore(text: string, index: number): string {
  let window = text.slice(Math.max(0, index - 250), index);
  const prev = [...window.matchAll(EMAIL_RE)].pop();
  if (prev) window = window.slice((prev.index ?? 0) + prev[0].length);
  const parts = window.split(/[.!?\n](?=\s|$)/);
  return parts.slice(-2).join('.');
}

/**
 * First email in `text` that looks like a way to reach the recruiter: not a
 * generic inbox (info@, careers@ ...) and not an accommodation, fraud,
 * privacy or helpdesk address, by name or by the sentence around it.
 */
export function pickRecruiterEmail(text: string): string | null {
  for (const m of text.matchAll(EMAIL_RE)) {
    const email = m[0].replace(GLUED_LABEL, '');
    if (!email.includes('@') || email.startsWith('@')) continue;
    const local = email.split('@')[0];
    if (GENERIC_EMAIL.test(email) || NON_RECRUITING_LOCAL.test(local)) continue;
    if (NON_RECRUITING_CONTEXT.test(textBefore(text, m.index ?? 0))) continue;
    return email;
  }
  return null;
}

function firstMatch(text: string, re: RegExp): string | null {
  const m = text.match(re);
  return m ? m[0] : null;
}

function extractPhone(text: string): string | null {
  for (const cand of text.match(PHONE_RE) ?? []) {
    const digits = cand.replace(/\D/g, '').replace(/^91/, '').replace(/^0/, '');
    if (/^[6-9]\d{9}$/.test(digits)) return digits;
  }
  return null;
}

/**
 * A person's name introduced by a trigger phrase, or null. Tries every
 * trigger in the text; a candidate is the 2+ Title-Case words on one line
 * before any word that marks a phrase/team/title, and must not share a word
 * with the company's name ("Capital One Recruiting").
 */
export function extractName(text: string, companyName?: string | null): string | null {
  const companyWords = new Set((companyName ?? '').toLowerCase().split(/[^a-z]+/).filter((w) => w.length > 2));
  for (const trig of text.matchAll(NAME_TRIGGER)) {
    const after = text.slice((trig.index ?? 0) + trig[0].length);
    const m = after.match(TITLECASE_NAME);
    if (!m) continue;
    // Keep the words before the first non-name word, so "Priya Shah Talent
    // Acquisition" gives "Priya Shah" and "Center Automation" gives nothing.
    const all = m[2].replace(NAME_TRAILER, '').trim().split(/[ \t]+/);
    const cut = all.findIndex((w) => NOT_A_NAME_WORD.has(w.toLowerCase()));
    const words = cut === -1 ? all : all.slice(0, cut);
    if (words.length < 2) continue;
    if (words.some((w) => companyWords.has(w.toLowerCase()))) continue;
    return words.join(' ');
  }
  return null;
}

function extractRecruiter(raw: Raw, description: string | null, companyName?: string | null): RecruiterInfo {
  // 1. Structured fields the portal may provide directly
  let name = pick(raw, ['recruiterName', 'posterName', 'hiringManager', 'contactName'])
    ?? pickNested(raw, [['recruiter', 'name'], ['poster', 'name'], ['hiringTeam', 'name']]);
  let email = pick(raw, ['recruiterEmail', 'contactEmail', 'hrEmail'])
    ?? pickNested(raw, [['recruiter', 'email']]);
  let phone = pick(raw, ['recruiterPhone', 'contactNumber', 'mobile', 'phone'])
    ?? pickNested(raw, [['recruiter', 'phone']]);
  let linkedin = pick(raw, ['recruiterLinkedin', 'recruiterProfileUrl', 'posterProfileUrl'])
    ?? pickNested(raw, [['recruiter', 'linkedinUrl'], ['poster', 'profileUrl']]);

  // 2. Mine the description text as a fallback
  if (description) {
    const text = description.replace(/<[^>]+>/g, ' '); // strip HTML if any

    if (!linkedin) linkedin = firstMatch(text, LINKEDIN_PROFILE_RE);

    if (!email) email = pickRecruiterEmail(text);
    if (!phone) phone = extractPhone(text);
    if (!name) name = extractName(text, companyName);
  }

  return { name, email, phone, linkedin };
}

/**
 * Re-mine recruiter details from a job's description. Call AFTER a portal
 * hydrates a description that was empty at normalize time (e.g. LinkedIn list
 * rows get their description filled later). No-op if a recruiter was already
 * found or there's still no description.
 */
export function reextractRecruiter(job: NormalizedJob): void {
  if (!job.job_description) return;
  const r = extractRecruiter({}, job.job_description, job.company_name);
  // Additive: fill only the fields still empty, so a LinkedIn job poster
  // (name + profile URL) and a description contact (email + phone) can BOTH
  // land on the same row rather than one clobbering the other.
  if (!job.recruiter_name && r.name) job.recruiter_name = r.name;
  if (!job.recruiter_email && r.email) job.recruiter_email = r.email;
  if (!job.recruiter_phone && r.phone) job.recruiter_phone = r.phone;
  if (!job.recruiter_linkedin && r.linkedin) job.recruiter_linkedin = canonicalizeUrl(r.linkedin) ?? r.linkedin;
  job.recruiter_found = Boolean(job.recruiter_name || job.recruiter_email || job.recruiter_phone || job.recruiter_linkedin);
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

  // 'locations' is Foundit's (a plain string, e.g. "Raipur, India").
  const location = pick(raw, ['location', 'jobLocation', 'city', 'placeOfWork', 'formattedLocation', 'locations'])
    ?? pickNested(raw, [['placeholders', 'location'], ['company', 'location']]);

  const parsedSalary = parseSalary(
    raw.salary ?? raw.salaryRange ?? raw.compensation ?? raw.salaryDetail
      ?? pickNested(raw, [['placeholders', 'salary']])
  );
  // Exact annual figures: Naukri nests them in salaryDetail (zeros when
  // hidden), Foundit puts them at the top level with a hideSalary flag.
  const sd = (raw.salaryDetail && typeof raw.salaryDetail === 'object' ? raw.salaryDetail : {}) as Raw;
  const sdNum = (v: unknown) => (typeof v === 'number' && v > 0 ? v : null);
  const hidden = raw.hideSalary === true || raw.jobSalaryConfidential === true;
  const exactMin = sdNum(sd.minimumSalary) ?? (hidden ? null : sdNum(raw.minimumSalary));
  const exactMax = sdNum(sd.maximumSalary) ?? (hidden ? null : sdNum(raw.maximumSalary));
  const exactCur = typeof sd.currency === 'string' ? sd.currency : typeof raw.currencyCode === 'string' ? raw.currencyCode : null;
  const salary = {
    min: exactMin ?? parsedSalary.min,
    max: exactMax ?? parsedSalary.max,
    currency: (exactMin ? exactCur : null) ?? parsedSalary.currency,
  };
  const experience = parseExperience(
    raw.experience ?? raw.requiredExperience ?? raw.exp ?? raw.experienceText
      ?? pickNested(raw, [['placeholders', 'experience']])
  );
  // Actors that expose numeric min/max directly win over parsed text
  const expMinRaw = raw.minimumExperience ?? raw.experienceMin ?? raw.minExp;
  const expMaxRaw = raw.maximumExperience ?? raw.experienceMax ?? raw.maxExp;
  const experienceMin = typeof expMinRaw === 'number' ? expMinRaw : experience.min;
  const experienceMax = typeof expMaxRaw === 'number' ? expMaxRaw : experience.max;

  const rawDescription = pick(raw, ['description', 'jobDescription', 'jobDescriptionText', 'details', 'descriptionText', 'descriptionHtml', 'descriptionPlain']);
  const description = rawDescription ? htmlToText(rawDescription) : null;
  const applyLink = pick(raw, ['applyUrl', 'applyLink', 'externalApplyLink', 'applicationUrl']);

  const companyName = pick(raw, ['company', 'companyName', 'employer', 'employerName', 'organization'])
    ?? pickNested(raw, [['company', 'name'], ['companyDetails', 'name']]);

  const recruiter = extractRecruiter(raw, description, companyName);
  const recruiterFound = Boolean(recruiter.name || recruiter.linkedin || recruiter.email || recruiter.phone);
  const jobTitle = pick(raw, ['title', 'jobTitle', 'positionName', 'position', 'name', 'designation']);

  return {
    job_id: pick(raw, ['id', 'jobId', 'job_id', 'jobKey', 'jobPostingId']),
    source_portal: sourcePortal,
    job_url: jobUrl,
    company_name: companyName,
    company_website: pick(raw, ['companyWebsite', 'companyUrl', 'employerWebsite'])
      ?? pickNested(raw, [['company', 'website'], ['companyDetails', 'url']]),
    industry: pick(raw, ['industry', 'industryName', 'sector'])
      ?? pickNested(raw, [['company', 'industry']]),
    company_size: pick(raw, ['companySize', 'employeeCount', 'staffCount'])
      ?? pickNested(raw, [['company', 'size'], ['companyDetails', 'employeesRange']]),
    job_title: jobTitle,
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
        // createdDate: Naukri; pubDate: Indeed; createdAt: Foundit (epoch ms)
        ?? raw.createdDate ?? raw.pubDate ?? raw.createdAt ?? raw.footerPlaceholderLabel
        ?? pickNested(raw, [['placeholders', 'postedDate']])
    ),
    expiry_date: parsePostedDate(raw.expiryDate ?? raw.validThrough ?? raw.expireAt ?? null),
    job_description: description ? description.slice(0, MAX_DESCRIPTION_CHARS) : null,   // already HTML-stripped
    skills: extractSkills(raw),
    education: pick(raw, ['education', 'educationRequirement', 'qualification', 'qualifications']),
    recruiter_name: recruiter.name,
    recruiter_email: recruiter.email,
    recruiter_phone: recruiter.phone,
    recruiter_linkedin: recruiter.linkedin ? canonicalizeUrl(recruiter.linkedin) ?? recruiter.linkedin : null,
    recruiter_found: recruiterFound,
    matched_role: null,   // populated by scrape-jobs after role classification
    dedupe_fingerprint: computeFingerprint(companyName, jobTitle, location),
    application_link: applyLink ? canonicalizeUrl(applyLink) : null,
    status: 'active',
    last_checked_at: new Date().toISOString(),
    raw,
  };
}

// ── Cross-portal duplicate fingerprint ───────────────────────────────────────
//  job_url dedup only catches the SAME url seen twice. It can't catch the same
//  underlying job posted independently on, say, LinkedIn and on the company's
//  own career page — two different URLs. computeFingerprint() gives those a
//  shared, conservative key (normalized company + title + city) so a separate
//  reconciliation pass (lib/supabase.ts → reconcileDuplicates) can find and
//  merge them post-scrape. Deliberately exact-ish, not fuzzy: a false merge
//  (two different jobs treated as one) is worse than a missed one.

const FINGERPRINT_NOISE_RE = /\b(pvt|ltd|private|limited|inc|llc|corp|corporation|technologies|technology|india)\b/g;

function normalizeForFingerprint(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(FINGERPRINT_NOISE_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function computeFingerprint(
  companyName: string | null,
  jobTitle: string | null,
  location: string | null,
): string {
  const company = normalizeForFingerprint(companyName ?? '');
  const title = normalizeForFingerprint(jobTitle ?? '');
  const city = normalizeForFingerprint((location ?? '').split(',')[0] ?? '');
  return `${company}|${title}|${city}`;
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
