import { Model, Types } from 'mongoose';
import { CampaignDocument, SessionDocument } from '../schemas/session.schema';
import { SessionTemplateDocument } from '../schemas/session-template.schema';
import { AiService } from '../ai/ai.service';
import { PERMISSIONS_KEY } from '../auth/permissions.guard';
import { CampaignsController } from './campaigns.controller';
import { CampaignsService } from './campaigns.service';
import { buildCampaignProgress, percentOf } from './campaign-progress';

const counts = (invited: unknown, completed: unknown) => ({
  _id: new Types.ObjectId(),
  progress: { invited, completed },
});

describe('buildCampaignProgress (weighted rollup)', () => {
  it('1: single child session', () => {
    expect(buildCampaignProgress([counts(100, 40)])).toMatchObject({
      totalInvited: 100,
      totalCompleted: 40,
      percentage: 40,
    });
  });

  it('2: multiple child sessions sum counts', () => {
    const p = buildCampaignProgress([
      counts(100, 80),
      counts(50, 25),
      counts(150, 45),
    ]);
    expect(p).toEqual({
      totalInvited: 300,
      totalCompleted: 150,
      percentage: 50,
      hasDataIssue: false,
    });
  });

  it('3: weighted, not an average of percentages', () => {
    const p = buildCampaignProgress([counts(10, 10), counts(90, 0)]);
    expect(p.totalInvited).toBe(100);
    expect(p.totalCompleted).toBe(10);
    expect(p.percentage).toBe(10); // average of 100% and 0% would be 50
  });

  it('4: no child sessions', () => {
    expect(buildCampaignProgress([])).toEqual({
      totalInvited: 0,
      totalCompleted: 0,
      percentage: 0,
      hasDataIssue: false,
    });
  });

  it('5: zero invited gives 0%, never NaN/Infinity', () => {
    const p = buildCampaignProgress([counts(0, 0), counts(0, 0)]);
    expect(p.percentage).toBe(0);
    expect(Number.isFinite(p.percentage)).toBe(true);
    expect(percentOf(5, 0)).toBe(0);
  });

  it('6: only actual completed participants count (partial and not-started sessions)', () => {
    const p = buildCampaignProgress([
      counts(20, 5),
      counts(30, 0),
      counts(0, 0),
    ]);
    expect(p.totalCompleted).toBe(5);
    expect(p.totalInvited).toBe(50);
    expect(p.percentage).toBe(10);
  });

  it('11: missing/malformed/negative counts are treated as 0', () => {
    const p = buildCampaignProgress([
      { _id: 'a' },
      { _id: 'b', progress: null },
      counts('x', NaN),
      counts(-5, -1),
      counts(Infinity, undefined),
      counts(10, 5),
    ]);
    expect(p).toEqual({
      totalInvited: 10,
      totalCompleted: 5,
      percentage: 50,
      hasDataIssue: false,
    });
  });

  it('11: completed > invited is flagged, percentage never exceeds 100', () => {
    const p = buildCampaignProgress([counts(10, 15)]);
    expect(p.hasDataIssue).toBe(true);
    expect(p.totalCompleted).toBe(15);
    expect(p.percentage).toBe(100);
  });
});

// ---- service level: list/detail against an in-memory fake of the two collections ----------

const ORG_A = new Types.ObjectId();
const ORG_B = new Types.ObjectId();

type FakeSession = {
  _id: Types.ObjectId;
  orgId: Types.ObjectId;
  campaignId: Types.ObjectId;
  title: string;
  status: string;
  progress: {
    invited: number;
    completed: number;
    percent: number;
    health: string;
  };
};

function session(
  orgId: Types.ObjectId,
  campaignId: Types.ObjectId,
  invited: number,
  completed: number,
  status = 'ongoing',
): FakeSession {
  return {
    _id: new Types.ObjectId(),
    orgId,
    campaignId,
    title: `S${invited}/${completed}`,
    status,
    progress: { invited, completed, percent: 0, health: 'on_track' },
  };
}

function campaignDoc(orgId: Types.ObjectId, id: Types.ObjectId, title = 'C') {
  return {
    _id: id,
    orgId,
    title,
    type: 'independent',
    status: 'ongoing',
    createdBy: new Types.ObjectId(),
    sessionsCompleted: 1,
    sessionsTotal: 3,
    percent: 33,
    health: 'on_track',
  };
}

type SessionFilter = { orgId: Types.ObjectId; campaignId: unknown };

function makeFake(
  campaignDocs: ReturnType<typeof campaignDoc>[],
  store: FakeSession[],
) {
  const find = jest.fn((filter: SessionFilter) => {
    const raw = filter.campaignId;
    const ids =
      raw && typeof raw === 'object' && '$in' in raw
        ? (raw as { $in: Types.ObjectId[] }).$in
        : [raw as Types.ObjectId];
    const rows = store.filter(
      (s) =>
        s.orgId.equals(filter.orgId) &&
        ids.some((id) => id.equals(s.campaignId)),
    );
    return {
      lean: () => Promise.resolve(rows),
      sort: () => ({ lean: () => Promise.resolve(rows) }),
    };
  });
  const campaigns = {
    find: jest.fn((filter: { orgId: Types.ObjectId }) => ({
      sort: () => ({
        limit: () => ({
          lean: () =>
            Promise.resolve(
              campaignDocs.filter((c) => c.orgId.equals(filter.orgId)),
            ),
        }),
      }),
    })),
    findOne: jest.fn((filter: { _id: string; orgId: Types.ObjectId }) => ({
      lean: () =>
        Promise.resolve(
          campaignDocs.find(
            (c) =>
              String(c._id) === String(filter._id) &&
              c.orgId.equals(filter.orgId),
          ) ?? null,
        ),
    })),
  };
  const service = new CampaignsService(
    campaigns as unknown as Model<CampaignDocument>,
    { find } as unknown as Model<SessionDocument>,
    {} as unknown as Model<SessionTemplateDocument>,
    {} as unknown as AiService,
  );
  return { service, find };
}

describe('CampaignsService progress rollup', () => {
  const c1 = new Types.ObjectId();
  const c2 = new Types.ObjectId();
  const cEmpty = new Types.ObjectId();
  const docs = [
    campaignDoc(ORG_A, c1, 'One'),
    campaignDoc(ORG_A, c2, 'Two'),
    campaignDoc(ORG_A, cEmpty, 'Empty'),
  ];

  it('7: another organization cannot contribute to a campaign, in list or detail', async () => {
    const store = [
      session(ORG_A, c1, 100, 80),
      session(ORG_B, c1, 1000, 1000), // same campaignId, different org
    ];
    const { service, find } = makeFake(docs, store);

    const list = await service.list(ORG_A.toString());
    expect(list.items.find((i) => i.id === String(c1))?.progress).toMatchObject(
      {
        totalInvited: 100,
        totalCompleted: 80,
      },
    );
    const detail = await service.getOne(ORG_A.toString(), String(c1));
    expect(detail.progress?.totalInvited).toBe(100);
    expect(detail.sessions).toHaveLength(1);
    for (const [filter] of find.mock.calls) {
      expect(filter.orgId.toString()).toBe(ORG_A.toString());
    }
  });

  it('8: sessions are grouped under the correct campaign; campaigns without children get 0%', async () => {
    const store = [session(ORG_A, c1, 100, 50), session(ORG_A, c2, 10, 10)];
    const { service, find } = makeFake(docs, store);

    const list = await service.list(ORG_A.toString());
    const byId = Object.fromEntries(list.items.map((i) => [i.id, i.progress]));
    expect(byId[String(c1)]).toMatchObject({
      totalInvited: 100,
      totalCompleted: 50,
      percentage: 50,
    });
    expect(byId[String(c2)]).toMatchObject({
      totalInvited: 10,
      totalCompleted: 10,
      percentage: 100,
    });
    expect(byId[String(cEmpty)]).toEqual({
      totalInvited: 0,
      totalCompleted: 0,
      percentage: 0,
      hasDataIssue: false,
    });
    // a single session query serves the whole board (no N+1)
    expect(find).toHaveBeenCalledTimes(1);
  });

  it('9 + 10: list and detail agree, and a changed completion count shows on refetch', async () => {
    const s1 = session(ORG_A, c1, 100, 80);
    const s2 = session(ORG_A, c1, 50, 25);
    const s3 = session(ORG_A, c1, 150, 45);
    const { service } = makeFake(docs, [s1, s2, s3]);

    const listBefore = await service.list(ORG_A.toString());
    const detailBefore = await service.getOne(ORG_A.toString(), String(c1));
    const cardBefore = listBefore.items.find(
      (i) => i.id === String(c1),
    )?.progress;
    expect(cardBefore).toEqual(detailBefore.progress);
    expect(cardBefore).toMatchObject({
      totalInvited: 300,
      totalCompleted: 150,
      percentage: 50,
    });
    expect(detailBefore.sessionProgress?.map((p) => p.percentage)).toEqual([
      80, 50, 30,
    ]);

    s3.progress.completed = 75; // a response was recorded
    const listAfter = await service.list(ORG_A.toString());
    const detailAfter = await service.getOne(ORG_A.toString(), String(c1));
    const cardAfter = listAfter.items.find(
      (i) => i.id === String(c1),
    )?.progress;
    expect(cardAfter).toEqual(detailAfter.progress);
    expect(cardAfter).toMatchObject({
      totalInvited: 300,
      totalCompleted: 180,
      percentage: 60,
    });
  });

  it('12: existing campaign fields keep their meaning (session-count percent untouched)', async () => {
    const { service } = makeFake(docs, [session(ORG_A, c1, 100, 10)]);
    const detail = await service.getOne(ORG_A.toString(), String(c1));
    expect(detail).toMatchObject({
      id: String(c1),
      title: 'One',
      status: 'ongoing',
      sessionsCompleted: 1,
      sessionsTotal: 3,
      percent: 33,
    });
    expect(detail.sessions).toHaveLength(1);
    await expect(service.getOne(ORG_B.toString(), String(c1))).rejects.toThrow(
      'Program not found',
    );
  });

  it('14: detail carries an execution summary built from the same org-scoped sessions', async () => {
    const store = [
      session(ORG_A, c1, 100, 80),
      session(ORG_A, c1, 10, 10),
      session(ORG_B, c1, 1000, 1000), // other org: must not be counted
    ];
    const { service } = makeFake(docs, store);
    const detail = await service.getOne(ORG_A.toString(), String(c1));
    expect(detail.summary).toBeDefined();
    expect(detail.summary?.totalSessions).toBe(detail.sessions.length);
    expect(detail.summary?.totalSessions).toBe(2);
    const counted = Object.values(detail.summary?.statusCounts ?? {}).reduce(
      (a, b) => a + b,
      0,
    );
    expect(counted).toBe(2);
  });

  it('14: a malformed campaign id is a 404, not a cast error', async () => {
    const { service } = makeFake(docs, []);
    await expect(service.getOne(ORG_A.toString(), 'not-an-id')).rejects.toThrow(
      'Program not found',
    );
  });

  it('12: read routes still require campaigns:read', () => {
    const handler = (name: 'list' | 'getOne') =>
      Object.getOwnPropertyDescriptor(CampaignsController.prototype, name)
        ?.value as object;
    expect(Reflect.getMetadata(PERMISSIONS_KEY, handler('list'))).toEqual([
      'campaigns:read',
    ]);
    expect(Reflect.getMetadata(PERMISSIONS_KEY, handler('getOne'))).toEqual([
      'campaigns:read',
    ]);
  });

  it('13: drafting Step 1 requires both campaigns:write and ai:use', () => {
    const handler = Object.getOwnPropertyDescriptor(
      CampaignsController.prototype,
      'generateStep1',
    )?.value as object;
    expect(Reflect.getMetadata(PERMISSIONS_KEY, handler)).toEqual([
      'campaigns:write',
      'ai:use',
    ]);
  });
});
