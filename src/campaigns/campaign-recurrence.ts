import { BadRequestException } from '@nestjs/common';
import type { CampaignCadence } from '@pulsefeedback/shared';
import { CAMPAIGN_CADENCES } from './dto/campaign.dto';
import { toMs } from './campaign-status';

type DateInput = Date | string | number | null | undefined;

export function isCampaignCadence(v: unknown): v is CampaignCadence {
  return typeof v === 'string' && (CAMPAIGN_CADENCES as readonly string[]).includes(v);
}

/**
 * Checks a recurrence end against the program's own dates. Schema + validation only: nothing
 * here schedules, clones or runs anything.
 *  - It must be a real date.
 *  - It must come after `floorMs` (the planned start, or "now" when the end is being set).
 *  - It must not fall before the program's own window end, which would end the repeat early.
 * Pass `floorMs: null` to skip the floor, e.g. when only the program window moved.
 */
export function assertRecurrenceEnd(
  recurrenceEnd: DateInput,
  window: { startAt?: DateInput; endAt?: DateInput },
  floorMs: number | null,
): number {
  const endMs = toMs(recurrenceEnd);
  if (endMs === null) throw new BadRequestException('Recurrence end date is invalid');
  const startMs = toMs(window.startAt);
  const windowEndMs = toMs(window.endAt);
  const lowerBound = startMs ?? floorMs;
  if (lowerBound !== null && endMs <= lowerBound) {
    throw new BadRequestException(
      startMs !== null
        ? 'Recurrence end date must be after the program start'
        : 'Recurrence end date must be in the future',
    );
  }
  if (windowEndMs !== null && endMs < windowEndMs) {
    throw new BadRequestException('Recurrence end date cannot be before the program end date');
  }
  return endMs;
}

/**
 * Create-time rules for a recurring program: both a cadence and an end date are required.
 * (To make the end date optional later, drop the `recurrenceEndAt` check here.)
 */
export function resolveRecurrenceForCreate(
  input: {
    cadence?: string | null;
    recurrenceEndAt?: string | null;
    startAt?: string | null;
    endAt?: string | null;
  },
  nowMs: number = Date.now(),
): { cadence: CampaignCadence; recurrenceEndAt: Date } {
  if (!isCampaignCadence(input.cadence)) {
    throw new BadRequestException(
      'Cadence is required for a recurring program: weekly, monthly or quarterly',
    );
  }
  if (!input.recurrenceEndAt) {
    throw new BadRequestException('Recurrence end date is required for a recurring program');
  }
  const endMs = assertRecurrenceEnd(input.recurrenceEndAt, input, nowMs);
  return { cadence: input.cadence, recurrenceEndAt: new Date(endMs) };
}
