import { BadRequestException } from '@nestjs/common';

/**
 * Campaign lifecycle status resolution. Backend time is the only authority: callers pass one
 * `nowMs` per request so a single response never mixes two clock readings.
 *
 * Stored status semantics (unchanged):
 *  - draft / archived / completed are terminal-or-manual and never re-derived.
 *  - scheduled / ongoing are "launched" and follow the start/end window.
 */

export type CampaignStatus = 'draft' | 'scheduled' | 'ongoing' | 'completed' | 'archived';

type DateInput = Date | string | number | null | undefined;

/** Epoch ms for a Date/ISO string/number, or null when absent or unparseable. */
export function toMs(v: DateInput): number | null {
  if (v === null || v === undefined || v === '') return null;
  const ms = v instanceof Date ? v.getTime() : new Date(v).getTime();
  return Number.isNaN(ms) ? null : ms;
}

/**
 * The status a campaign effectively has at `nowMs`.
 *  - end reached            → completed
 *  - start reached          → ongoing
 *  - start still in future  → scheduled
 * A launched campaign whose window is unusable keeps its stored status rather than guessing.
 */
export function resolveCampaignStatus<S extends string>(
  stored: S,
  startAt: DateInput,
  endAt: DateInput,
  nowMs: number = Date.now(),
): S | 'scheduled' | 'ongoing' | 'completed' {
  if (stored !== 'scheduled' && stored !== 'ongoing') return stored;
  const startMs = toMs(startAt);
  const endMs = toMs(endAt);
  if (startMs === null || endMs === null) return stored;
  if (nowMs >= endMs) return 'completed';
  if (nowMs >= startMs) return 'ongoing';
  return 'scheduled';
}

/** Status a campaign gets the moment it is launched with this window. */
export function launchStatusFor(
  startMs: number,
  endMs: number,
  nowMs: number = Date.now(),
): 'scheduled' | 'ongoing' | 'completed' {
  return resolveCampaignStatus('ongoing', startMs, endMs, nowMs);
}

/**
 * Validates a start/end pair and returns it as epoch ms. Malformed dates and `end <= start`
 * are rejected with the same 400 messages the launch endpoint has always used.
 */
export function parseLaunchWindow(
  startAt: DateInput,
  endAt: DateInput,
): { startMs: number; endMs: number } {
  const startMs = toMs(startAt);
  const endMs = toMs(endAt);
  if (startMs === null) throw new BadRequestException('Start date/time is invalid');
  if (endMs === null) throw new BadRequestException('End date/time is invalid');
  if (endMs <= startMs) {
    throw new BadRequestException('End date/time must be after start date/time');
  }
  return { startMs, endMs };
}
