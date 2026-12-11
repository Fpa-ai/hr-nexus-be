import { Types } from 'mongoose';
import { buildCampaignSummary, type SummarySession } from './campaign-summary';

const NOW = Date.parse('2026-06-15T12:00:00Z');
const day = 24 * 60 * 60 * 1000;

function s(over: Partial<SummarySession> & { invited?: number; completed?: number } = {}): SummarySession {
  const { invited = 0, completed = 0, ...rest } = over;
  return {
    _id: new Types.ObjectId(),
    status: 'draft',
    type: 'survey',
    endAt: new Date(NOW + 5 * day),
    progress: { invited, completed },
    ...rest,
  };
}

describe('buildCampaignSummary', () => {
  it('handles a campaign with zero sessions without dividing by zero', () => {
    const r = buildCampaignSummary('ongoing', [], NOW);
    expect(r.totalSessions).toBe(0);
    expect(r.completionPercent).toBe(0);
    expect(r.statusCounts).toEqual({ draft: 0, scheduled: 0, ongoing: 0, completed: 0, archived: 0 });
    expect(r.overdueSessionIds).toEqual([]);
    expect(r.attention).toEqual([]);
    expect(r.generatedAt).toBe(new Date(NOW).toISOString());
  });

  it('counts every session in exactly one status bucket (buckets sum to total)', () => {
    const r = buildCampaignSummary(
      'ongoing',
      [
        s({ status: 'completed' }),
        s({ status: 'completed' }),
        s({ status: 'ongoing' }),
        s({ status: 'scheduled' }),
        s({ status: 'draft' }),
        s({ status: 'archived' }),
      ],
      NOW,
    );
    expect(r.statusCounts).toEqual({ draft: 1, scheduled: 1, ongoing: 1, completed: 2, archived: 1 });
    expect(Object.values(r.statusCounts).reduce((a, b) => a + b, 0)).toBe(r.totalSessions);
    expect(r.completionPercent).toBe(33);
  });

  it('reports 100% when all sessions are completed', () => {
    const r = buildCampaignSummary('completed', [s({ status: 'completed' }), s({ status: 'completed' })], NOW);
    expect(r.completionPercent).toBe(100);
    expect(r.attention).toEqual([]);
  });

  it('distributes session types and treats an unknown status as draft', () => {
    const r = buildCampaignSummary(
      'draft',
      [s({ type: 'survey' }), s({ type: 'one_on_one' }), s({ type: 'one_on_one', status: 'weird' })],
      NOW,
    );
    expect(r.typeCounts).toEqual({ one_on_one: 2, survey: 1 });
    expect(r.statusCounts.draft).toBe(3);
  });

  it('flags launched, open sessions whose window has passed as overdue', () => {
    const late = s({ status: 'ongoing', endAt: new Date(NOW - day), invited: 4 });
    const lateScheduled = s({ status: 'scheduled', endAt: new Date(NOW - 2 * day) });
    const doneLate = s({ status: 'completed', endAt: new Date(NOW - day) });
    const onTime = s({ status: 'ongoing', endAt: new Date(NOW + day), invited: 4 });
    const r = buildCampaignSummary('ongoing', [late, lateScheduled, doneLate, onTime], NOW);
    expect(r.overdueSessionIds.sort()).toEqual([String(late._id), String(lateScheduled._id)].sort());
    expect(r.attention.filter((a) => a.reason === 'overdue')).toHaveLength(2);
  });

  it('never calls anything overdue before the campaign is launched', () => {
    const r = buildCampaignSummary('draft', [s({ endAt: new Date(NOW - 30 * day) })], NOW);
    expect(r.overdueSessionIds).toEqual([]);
  });

  it('ignores sessions without a usable end date when judging overdue', () => {
    const r = buildCampaignSummary(
      'ongoing',
      [s({ status: 'ongoing', endAt: null, invited: 1 }), s({ status: 'ongoing', endAt: 'nope', invited: 1 })],
      NOW,
    );
    expect(r.overdueSessionIds).toEqual([]);
  });

  it('flags ongoing sessions with nobody invited, and counter inconsistencies', () => {
    const empty = s({ status: 'ongoing', invited: 0 });
    const broken = s({ status: 'completed', invited: 2, completed: 5 });
    const fine = s({ status: 'ongoing', invited: 3, completed: 1 });
    const r = buildCampaignSummary('ongoing', [empty, broken, fine], NOW);
    expect(r.attention).toEqual([
      { sessionId: String(empty._id), reason: 'ongoing_no_participants' },
      { sessionId: String(broken._id), reason: 'data_issue' },
    ]);
  });

  it('does not treat a scheduled session with no invitees as needing attention', () => {
    const r = buildCampaignSummary('scheduled', [s({ status: 'scheduled', invited: 0 })], NOW);
    expect(r.attention).toEqual([]);
  });
});
