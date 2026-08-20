// ─────────────────────────────────────────────────────────────────────────────
//  Shared India/remote location relevance check, used by every portal whose
//  underlying source is global (ATS company boards, Workday). Extracted out of
//  lib/portals/ats.ts unchanged so lib/portals/workday.ts can reuse the exact
//  same rule instead of drifting a second copy.
// ─────────────────────────────────────────────────────────────────────────────

const INDIA_RE = /\b(india|bengaluru|bangalore|mumbai|delhi|hyderabad|pune|chennai|kolkata|gurgaon|gurugram|noida|remote[\s-]*india|india[\s-]*remote)\b/i;
const GENERIC_REMOTE_RE = /^(remote|anywhere|worldwide|global|remote\s*-?\s*(global|worldwide|anywhere))\.?$/i;

/**
 * True when a free-text location is India-based, or a truly location-agnostic
 * remote phrase (not a foreign HQ). Unknown/blank locations are KEPT — the
 * role filter still gates them — so we never drop a job purely for missing
 * location data.
 */
export function isRelevantLocation(location: string | null | undefined): boolean {
  if (!location) return true;
  const loc = location.trim();
  if (!loc) return true;
  if (INDIA_RE.test(loc)) return true;
  if (GENERIC_REMOTE_RE.test(loc)) return true;
  return false;
}
