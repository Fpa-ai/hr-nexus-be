import type {
  CampaignProgress,
  CampaignSessionProgress,
} from '@pulsefeedback/shared';

/** Minimal shape of a child session needed for the rollup (Session.progress counters). */
export interface SessionCounts {
  _id: unknown;
  progress?: { invited?: unknown; completed?: unknown } | null;
}

/** Missing, non-numeric, non-finite or negative counters count as 0. */
export function normalizeCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : 0;
}

/**
 * Weighted percentage: completed / invited. Never NaN/Infinity, and never above 100
 * (a completed > invited inconsistency is reported via hasDataIssue instead of >100%).
 */
export function percentOf(completed: number, invited: number): number {
  if (invited <= 0) return 0;
  return Math.min(100, Math.round((completed / invited) * 100));
}

export function sessionProgress(s: SessionCounts): CampaignSessionProgress {
  const invited = normalizeCount(s.progress?.invited);
  const completed = normalizeCount(s.progress?.completed);
  return {
    sessionId: String(s._id),
    invited,
    completed,
    percentage: percentOf(completed, invited),
    hasDataIssue: completed > invited,
  };
}

/**
 * Participation rollup across child sessions: sum(completed) / sum(invited).
 * This is deliberately NOT an average of per-session percentages.
 */
export function buildCampaignProgress(
  sessions: SessionCounts[],
): CampaignProgress {
  let totalInvited = 0;
  let totalCompleted = 0;
  let hasDataIssue = false;
  for (const s of sessions) {
    const p = sessionProgress(s);
    totalInvited += p.invited;
    totalCompleted += p.completed;
    hasDataIssue = hasDataIssue || p.hasDataIssue;
  }
  return {
    totalInvited,
    totalCompleted,
    percentage: percentOf(totalCompleted, totalInvited),
    hasDataIssue,
  };
}
