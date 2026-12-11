/**
 * Blocked-topics guardrail helpers (session- and org-level).
 *
 * `blockedTopics` is a literal list the AI must never bring up. Enforcement is deterministic
 * (plain text matching, never semantic) so it holds regardless of what the model does.
 */

/** Max blocked topics stored per session. */
export const MAX_BLOCKED_TOPICS = 20;
/** Max characters per blocked topic. */
export const MAX_BLOCKED_TOPIC_LENGTH = 80;

/** Lower-case, punctuation → spaces, collapsed — so "Pay-rise!" matches "pay rise". */
export function normalizeForMatch(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/**
 * Clean a client-supplied list: trim, collapse whitespace, cap length, drop empties and
 * case-insensitive duplicates (first spelling wins), cap the count. Never throws.
 */
export function normalizeBlockedTopics(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of input) {
    if (typeof raw !== 'string') continue;
    const value = raw.replace(/\s+/g, ' ').trim().slice(0, MAX_BLOCKED_TOPIC_LENGTH).trim();
    const key = normalizeForMatch(value);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(value);
    if (out.length >= MAX_BLOCKED_TOPICS) break;
  }
  return out;
}

/** Union of several lists (org + session), deduplicated, order preserved. No count cap. */
export function mergeBlockedTopics(...lists: Array<readonly string[] | null | undefined>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const list of lists) {
    for (const t of list ?? []) {
      const key = normalizeForMatch(t);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push(t.trim());
    }
  }
  return out;
}

/** The first blocked topic mentioned in `text`, or null. Literal phrase match on normalized text. */
export function findBlockedMention(
  text: string | null | undefined,
  blocked: readonly string[],
): string | null {
  if (!text || !blocked.length) return null;
  const haystack = ` ${normalizeForMatch(text)} `;
  for (const topic of blocked) {
    const needle = normalizeForMatch(topic);
    if (needle && haystack.includes(needle)) return topic;
  }
  return null;
}
