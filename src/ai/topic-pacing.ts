/**
 * Deterministic pacing rules for the 1:1 facilitator.
 *
 * The facilitator must stay on `topics[topicIndex]` until the employee has said something
 * substantive about it (or explicitly asks to move on). These helpers are used both by the
 * scripted fallback and as a server-side guard around the model, so a model that tries to
 * advance on a vague answer is overridden.
 */

export type TopicCoverage = 'covered' | 'skip' | 'needs_followup';

const SKIP_PATTERNS = [
  /\b(skip|pass)\b.{0,20}\b(this|that|it|topic|question|one)\b/i,
  /\b(move|moving|go|let'?s go|let us go)\s+(on|ahead|forward)\b/i,
  /\bnext (topic|question|one)\b/i,
  /\b(i('d| would)? rather not|don'?t want to) (talk|discuss|answer|say)\b/i,
  /^\s*(skip|pass|next)\s*[.!]?\s*$/i,
];

const VAGUE_ONLY =
  /^(idk|i don'?t know|dunno|not sure|no idea|nothing|none|nope|no|yes|yeah|yep|ok|okay|fine|good|maybe|same|n\/a|na|hmm+|lol|sure|alright|so so)[\s.!?,]*$/i;

/** Minimum words for a reply to count as substantive. */
export const MIN_SUBSTANTIVE_WORDS = 4;
/** A single reply at least this long is detailed enough to cover a topic on its own. */
export const DETAILED_REPLY_WORDS = 30;
/** Substantive replies required to cover a topic when none is individually detailed. */
export const REPLIES_TO_COVER = 2;

function wordCount(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

/** The employee explicitly asked to move on / skip the current topic. */
export function wantsToSkip(text: string | null | undefined): boolean {
  if (!text) return false;
  return SKIP_PATTERNS.some((re) => re.test(text.trim()));
}

/** A reply that actually says something about the topic (not "idk", "fine", "ok"). */
export function isSubstantive(text: string): boolean {
  const t = text.trim();
  if (!t || VAGUE_ONLY.test(t)) return false;
  return wordCount(t) >= MIN_SUBSTANTIVE_WORDS;
}

/**
 * Decide whether the topic is covered given the employee's replies TO THIS TOPIC (oldest first).
 *  - skip: the latest reply asks to move on (even if nothing else was said — avoids trapping them)
 *  - covered: ≥2 substantive replies, or one detailed reply
 *  - needs_followup: otherwise — probe deeper, do not advance
 */
export function assessTopicCoverage(replies: string[]): {
  status: TopicCoverage;
  substantive: string[];
} {
  const cleaned = replies.map((r) => r.trim()).filter(Boolean);
  const last = cleaned[cleaned.length - 1];
  const substantive = cleaned.filter((r) => !wantsToSkip(r) && isSubstantive(r));

  if (last && wantsToSkip(last)) return { status: 'skip', substantive };
  const detailed = substantive.some((r) => wordCount(r) >= DETAILED_REPLY_WORDS);
  if (substantive.length >= REPLIES_TO_COVER || detailed) return { status: 'covered', substantive };
  return { status: 'needs_followup', substantive };
}

/** Short, honest takeaway built only from what the employee said (never invented). */
export function buildTakeaway(substantive: string[], skipped: boolean): string {
  if (!substantive.length) {
    return skipped
      ? 'The employee chose to move on from this topic.'
      : 'Discussed during the AI 1:1 conversation.';
  }
  const joined = substantive.join(' ').replace(/\s+/g, ' ').trim();
  return joined.length > 500 ? `${joined.slice(0, 497)}...` : joined;
}

/** One-line version of a takeaway for the spoken transition. */
export function shortTakeaway(takeaway: string, max = 160): string {
  const t = takeaway.replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max);
  const lastSpace = cut.lastIndexOf(' ');
  return `${(lastSpace > 40 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`;
}

/** Probing question that stays on the current topic. */
export function followUpQuestion(topicTitle: string, repliesSoFar: number, lastWasVague: boolean): string {
  if (repliesSoFar === 0) {
    return `Let's talk about: ${topicTitle}. What stands out for you?`;
  }
  if (lastWasVague) {
    return `Could you say a bit more about ${topicTitle}? Even one concrete example would help.`;
  }
  return `Thanks — can you share a concrete example about ${topicTitle}, or what would help most?`;
}
