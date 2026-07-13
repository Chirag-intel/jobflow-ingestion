// ─────────────────────────────────────────────────────────────────────────────
//  Role targeting & intelligent title matching
//
//  Two jobs:
//   1. Provide the SEARCH QUERIES fed to each portal (the roles we hunt for).
//   2. CLASSIFY a scraped job title into one of our target roles — or reject it.
//      Searching "product manager" still returns "project manager", "product
//      marketing manager", etc.; the classifier keeps only genuine matches and
//      labels each job with a canonical `matched_role` for the summary.
//
//  Order matters: the most specific roles (AI/ML variants, "AI Product
//  Manager") are listed BEFORE generic ones ("Product Manager") so a title is
//  labelled with its most precise role. First match wins.
// ─────────────────────────────────────────────────────────────────────────────

export interface RoleDef {
  role: string;            // canonical label → stored as matched_role
  queries: string[];       // search strings sent to portals
  include: RegExp[];       // title matches any → candidate for this role
  exclude?: RegExp[];      // title matches any → NOT this role (false positives)
}

// AI / ML family first (most specific), so "AI Product Manager" ≠ "Product Manager".
export const ROLE_DEFS: RoleDef[] = [
  {
    role: 'AI Product Manager',
    queries: ['AI Product Manager'],
    include: [/\bai\b.*product manager/i, /product manager.*\bai\b/i, /\b(genai|ml)\s+product manager/i],
  },
  {
    role: 'Machine Learning Engineer',
    queries: ['Machine Learning Engineer', 'ML Engineer'],
    include: [/\bmachine learning engineer\b/i, /\bml engineer\b/i, /\bmle\b/i],
  },
  {
    role: 'GenAI Engineer',
    queries: ['GenAI Engineer', 'Generative AI Engineer'],
    include: [/\bgen(erative)?\s*-?\s*ai\b.*(engineer|developer)/i, /\bgenai\b/i],
  },
  {
    role: 'LLM Engineer',
    queries: ['LLM Engineer', 'Large Language Model Engineer'],
    include: [/\bllm(s)?\b/i, /large language model/i],
  },
  {
    role: 'Prompt Engineer',
    queries: ['Prompt Engineer'],
    include: [/\bprompt engineer(ing)?\b/i],
  },
  {
    role: 'NLP Engineer',
    queries: ['NLP Engineer'],
    include: [/\bnlp\b/i, /natural language processing/i],
  },
  {
    role: 'Computer Vision Engineer',
    queries: ['Computer Vision Engineer'],
    include: [/\bcomputer vision\b/i, /\bcv engineer\b/i],
  },
  {
    role: 'MLOps Engineer',
    queries: ['MLOps Engineer'],
    include: [/\bml\s*ops\b/i, /\bmlops\b/i],
  },
  {
    role: 'AI Research Engineer',
    queries: ['AI Research Engineer', 'Research Scientist AI', 'Applied Scientist'],
    include: [/\b(ai|ml|machine learning)\b.*research/i, /research\s+(engineer|scientist).*\b(ai|ml|nlp|deep learning)\b/i, /\bapplied scientist\b/i, /\bresearch scientist\b/i],
  },
  {
    role: 'AI Solutions Architect',
    queries: ['AI Solutions Architect'],
    include: [/\bai\b.*solutions?\s+architect/i, /solutions?\s+architect.*\bai\b/i],
  },
  {
    role: 'AI Consultant',
    queries: ['AI Consultant'],
    include: [/\bai\b.*consultant/i, /\bgenai\b.*consultant/i],
  },
  {
    role: 'Applied AI Engineer',
    queries: ['Applied AI Engineer'],
    include: [/\bapplied\s+(ai|machine learning)\b.*(engineer|scientist)/i],
  },
  {
    role: 'Data & AI Engineer',
    queries: ['Data and AI Engineer'],
    include: [/\bdata\s*(&|and)\s*ai\b/i],
  },
  {
    role: 'AI Engineer',
    queries: ['AI Engineer', 'Artificial Intelligence Engineer', 'Deep Learning Engineer'],
    include: [/\bai engineer\b/i, /artificial intelligence engineer/i, /\bdeep learning engineer\b/i, /\b(ai|ml)\s+(developer|scientist)\b/i, /\bartificial intelligence\b.*(developer|specialist)/i],
  },

  // ── Non-AI target roles ────────────────────────────────────────────────────
  {
    role: 'SDE 2',
    queries: ['SDE 2', 'Software Development Engineer II', 'Software Engineer II'],
    include: [/\bsde[\s-]?(2|ii)\b/i, /software development engineer[\s-]*(2|ii)\b/i, /software engineer[\s-]*(2|ii)\b/i, /\bsde[\s-]?l?2\b/i],
  },
  {
    role: 'Engineering Manager',
    queries: ['Engineering Manager'],
    include: [/\bengineering manager\b/i, /\bhead of engineering\b/i, /\bdirector of engineering\b/i, /\bmanager,?\s+engineering\b/i],
  },
  {
    role: 'Data Scientist',
    queries: ['Data Scientist'],
    include: [/\bdata scientist\b/i],
    exclude: [/\bdata science (intern|trainee)\b/i],
  },
  {
    role: 'AI Product Manager', // safety: caught above, kept for clarity
    queries: [],
    include: [],
  },
  {
    role: 'Product Manager',
    queries: ['Product Manager', 'Senior Product Manager', 'Associate Product Manager'],
    include: [/\bproduct manager\b/i, /\bproduct owner\b/i, /\b(a|g)pm\b/i],
    exclude: [/project manager/i, /program manager/i, /product marketing/i, /technical program/i],
  },
  {
    role: 'UI/UX Designer',
    queries: ['UI UX Designer', 'Product Designer', 'UX Designer'],
    include: [/\bui\s*\/?\s*ux\b/i, /\bux\s*\/?\s*ui\b/i, /\bux designer\b/i, /\bui designer\b/i, /\bproduct designer\b/i, /\buser experience designer\b/i, /\binteraction designer\b/i],
  },
  {
    role: 'Business Analyst',
    queries: ['Business Analyst'],
    include: [/\bbusiness analyst\b/i, /\bbusiness systems analyst\b/i],
    exclude: [/\bdata analyst\b/i],
  },
  {
    role: 'Sales Head',
    queries: ['Sales Head', 'Head of Sales', 'VP Sales'],
    include: [/\bsales head\b/i, /\bhead[\s,]+(of\s+)?sales\b/i, /\bvp[\s,]+(of\s+)?sales\b/i, /\bvice president[\s,]+(of\s+)?sales\b/i, /\bdirector[\s,]+(of\s+)?sales\b/i, /\bnational sales (head|manager|director)\b/i, /\bchief (revenue|sales) officer\b/i],
  },
  {
    role: 'Sales Growth Lead',
    queries: ['Sales Growth Lead', 'Growth Lead', 'Growth Manager'],
    include: [/\b(sales\s+)?growth\s+(lead|manager|head)\b/i, /\bsales growth\b/i, /\blead[\s,]+growth\b/i],
  },
];

/** Deduplicated list of search queries across all target roles. */
export function targetQueries(): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const def of ROLE_DEFS) {
    for (const q of def.queries) {
      const key = q.toLowerCase();
      if (!seen.has(key)) { seen.add(key); out.push(q); }
    }
  }
  return out;
}

/**
 * Classify a job title into a canonical target role, or null if it's not one
 * of the roles we want. First (most-specific) matching role wins.
 */
export function classifyRole(title: string | null | undefined): string | null {
  if (!title) return null;
  const t = title.trim();
  if (!t) return null;
  for (const def of ROLE_DEFS) {
    if (def.include.length === 0) continue;
    if (def.exclude?.some((re) => re.test(t))) continue;
    if (def.include.some((re) => re.test(t))) return def.role;
  }
  return null;
}

/** True when the title matches one of our target roles. */
export function matchesTargetRole(title: string | null | undefined): boolean {
  return classifyRole(title) !== null;
}

/** All canonical role labels (for docs / summary headers). */
export function allRoleLabels(): string[] {
  return [...new Set(ROLE_DEFS.map((d) => d.role))];
}
