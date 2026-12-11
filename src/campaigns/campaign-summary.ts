import type {
  CampaignAttentionItem,
  CampaignSummary,
  SessionStatus,
  SessionType,
} from '@pulsefeedback/shared';
import { normalizeCount, percentOf } from './campaign-progress';
import { toMs } from './campaign-status';

/** Minimal child-session shape the summary needs. */
export interface SummarySession {
  _id: unknown;
  status?: string | null;
  type?: string | null;
  endAt?: Date | string | null;
  progress?: { invited?: unknown; completed?: unknown } | null;
}

const STATUSES: SessionStatus[] = ['draft', 'scheduled', 'ongoing', 'completed', 'archived'];
const TYPES: SessionType[] = ['one_on_one', 'survey'];

/**
 * Execution summary for one campaign, computed from its live child sessions.
 *
 *  - Every session lands in exactly one status bucket, so the buckets always sum to the total.
 *  - `completionPercent` is completed / total over all child sessions (the same definition as the
 *    stored `Campaign.percent`, but never stale).
 *  - A session is overdue only when the campaign has been launched (status is not draft), the
 *    session's own window has passed and it is not completed/archived. A draft campaign carries
 *    placeholder dates, so nothing is ever called overdue before launch.
 *
 * `nowMs` is the single server clock reading for the response.
 */
export function buildCampaignSummary(
  campaignStatus: string,
  sessions: SummarySession[],
  nowMs: number = Date.now(),
): CampaignSummary {
  const statusCounts = Object.fromEntries(STATUSES.map((s) => [s, 0])) as Record<
    SessionStatus,
    number
  >;
  const typeCounts = Object.fromEntries(TYPES.map((t) => [t, 0])) as Record<SessionType, number>;
  const overdueSessionIds: string[] = [];
  const attention: CampaignAttentionItem[] = [];
  const launched = campaignStatus !== 'draft';

  for (const s of sessions) {
    const id = String(s._id);
    const status = (STATUSES as string[]).includes(String(s.status))
      ? (s.status as SessionStatus)
      : 'draft';
    statusCounts[status] += 1;
    if ((TYPES as string[]).includes(String(s.type))) typeCounts[s.type as SessionType] += 1;

    const open = status !== 'completed' && status !== 'archived';
    const endMs = toMs(s.endAt);
    if (launched && open && endMs !== null && endMs < nowMs) {
      overdueSessionIds.push(id);
      attention.push({ sessionId: id, reason: 'overdue' });
    }

    const invited = normalizeCount(s.progress?.invited);
    const completed = normalizeCount(s.progress?.completed);
    if (status === 'ongoing' && invited === 0) {
      attention.push({ sessionId: id, reason: 'ongoing_no_participants' });
    }
    if (completed > invited) attention.push({ sessionId: id, reason: 'data_issue' });
  }

  return {
    generatedAt: new Date(nowMs).toISOString(),
    totalSessions: sessions.length,
    statusCounts,
    typeCounts,
    completionPercent: percentOf(statusCounts.completed, sessions.length),
    overdueSessionIds,
    attention,
  };
}
