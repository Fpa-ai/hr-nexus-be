import { BadRequestException } from '@nestjs/common';
import { Model, Types } from 'mongoose';
import { AiService } from '../ai/ai.service';
import { CampaignDocument, SessionDocument } from '../schemas/session.schema';
import { SessionTemplateDocument } from '../schemas/session-template.schema';
import { CampaignsService } from './campaigns.service';

/**
 * Task 22: launch window → scheduled / ongoing, effective status on read, soft activation.
 * Server time is controlled by stubbing Date.now(), the only clock the service reads.
 */

const ORG_ID = new Types.ObjectId().toString();
const USER_ID = new Types.ObjectId().toString();
const CID = new Types.ObjectId().toString();
const NOW = Date.UTC(2026, 10, 15, 12, 0, 0);
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const iso = (ms: number) => new Date(ms).toISOString();

let clock = NOW;
beforeEach(() => {
  clock = NOW;
  jest.spyOn(Date, 'now').mockImplementation(() => clock);
});
afterEach(() => jest.restoreAllMocks());

function leanChain<T>(value: T) {
  return { lean: jest.fn().mockResolvedValue(value) };
}

type CampaignDoc = Record<string, unknown>;

function campaignDoc(over: CampaignDoc = {}): CampaignDoc {
  return {
    _id: new Types.ObjectId(),
    orgId: new Types.ObjectId(ORG_ID),
    title: 'T',
    type: 'independent',
    status: 'draft',
    sessionsTotal: 2,
    startAt: null,
    endAt: null,
    createdBy: new Types.ObjectId(USER_ID),
    ...over,
  };
}

function makeSession(n: number, over: CampaignDoc = {}) {
  return {
    _id: new Types.ObjectId(),
    orgId: new Types.ObjectId(ORG_ID),
    title: `S${n}`,
    type: 'survey',
    status: 'draft',
    startAt: null,
    endAt: null,
    createdBy: new Types.ObjectId(USER_ID),
    progress: { invited: 0, completed: 0, percent: 0, health: 'no_schedule' },
    save: jest.fn().mockResolvedValue(undefined),
    ...over,
  };
}

function makeService(opts: { campaign?: CampaignDoc; campaigns?: CampaignDoc[]; type?: string } = {}) {
  const campaign = opts.campaign ?? campaignDoc({ type: opts.type ?? 'independent' });
  const docs = [makeSession(1), makeSession(2)];
  const campaignsModel = {
    updateOne: jest.fn().mockResolvedValue({}),
    findOneAndUpdate: jest.fn().mockReturnValue(leanChain({ _id: 'x' })),
    findOne: jest.fn().mockReturnValue(leanChain(campaign)),
    find: jest.fn().mockReturnValue({
      sort: () => ({ limit: () => leanChain(opts.campaigns ?? [campaign]) }),
    }),
  };
  const sessionsModel = {
    updateMany: jest.fn().mockResolvedValue({}),
    find: jest.fn().mockImplementation(() => ({
      lean: () => Promise.resolve(docs),
      // launch() awaits find().sort(); getOne() chains .lean() onto it.
      sort: () => Object.assign(Promise.resolve(docs), { lean: () => Promise.resolve(docs) }),
    })),
  };
  const service = new CampaignsService(
    campaignsModel as unknown as Model<CampaignDocument>,
    sessionsModel as unknown as Model<SessionDocument>,
    { findOne: jest.fn() } as unknown as Model<SessionTemplateDocument>,
    {} as unknown as AiService,
  );
  return { service, campaignsModel, sessionsModel, docs, campaign };
}

/** The `$set` the launch wrote to the campaign (the first updateOne carrying a window). */
function launchWrite(campaignsModel: { updateOne: jest.Mock }) {
  const call = campaignsModel.updateOne.mock.calls.find(
    (c) => (c[1] as { $set?: { endAt?: unknown } }).$set?.endAt !== undefined,
  );
  expect(call).toBeDefined();
  return (call![1] as { $set: { status: string; startAt: Date; endAt: Date } }).$set;
}

describe('CampaignsService.launch — window decides scheduled vs ongoing', () => {
  it.each([
    ['A: tomorrow', NOW + DAY, 'scheduled'],
    ['B: next week', NOW + 7 * DAY, 'scheduled'],
    ['C: right now', NOW, 'ongoing'],
    ['D: yesterday (ends tomorrow)', NOW - DAY, 'ongoing'],
  ])('%s → %s', async (_label, startMs, expected) => {
    const { service, campaignsModel, docs } = makeService();
    const endMs = Math.max(startMs, NOW) + 14 * DAY;

    await service.launch(ORG_ID, new Types.ObjectId().toString(), {
      startAt: iso(startMs),
      endAt: iso(endMs),
    });

    const written = launchWrite(campaignsModel);
    expect(written.status).toBe(expected);
    expect(written.startAt.getTime()).toBe(startMs);
    expect(written.endAt.getTime()).toBe(endMs);
    // Child sessions follow: nothing opens early, a started campaign opens its first slot.
    expect(docs[0].status).toBe(expected);
    expect(docs[1].status).toBe(expected);
  });

  it('launch is org-scoped', async () => {
    const { service, campaignsModel } = makeService();
    await service.launch(ORG_ID, CID, { startAt: iso(NOW + DAY), endAt: iso(NOW + 3 * DAY) });
    const filter = campaignsModel.updateOne.mock.calls.find(
      (c) => (c[1] as { $set?: { endAt?: unknown } }).$set?.endAt !== undefined,
    )![0] as { orgId: Types.ObjectId };
    expect(filter.orgId.toString()).toBe(ORG_ID);
  });

  it('linked + future start: every step stays scheduled', async () => {
    const { service, docs } = makeService({ type: 'linked' });
    await service.launch(ORG_ID, CID, { startAt: iso(NOW + DAY), endAt: iso(NOW + 40 * DAY) });
    expect(docs.map((d) => d.status)).toEqual(['scheduled', 'scheduled']);
  });

  it('linked + started: first step ongoing, later step scheduled (unchanged)', async () => {
    const { service, docs } = makeService({ type: 'linked' });
    await service.launch(ORG_ID, CID, { startAt: iso(NOW - HOUR), endAt: iso(NOW + 40 * DAY) });
    expect(docs.map((d) => d.status)).toEqual(['ongoing', 'scheduled']);
  });

  it('E: a window that has already ended (stored endAt) launches as completed, not ongoing', async () => {
    const { service, campaignsModel, docs } = makeService({
      campaign: campaignDoc({ startAt: new Date(NOW - 3 * DAY), endAt: new Date(NOW - HOUR) }),
    });

    await service.launch(ORG_ID, CID, {});

    expect(launchWrite(campaignsModel).status).toBe('completed');
    expect(docs.map((d) => d.status)).toEqual(['completed', 'completed']);
  });

  it('E: an explicit endAt in the past is still rejected (existing rule)', async () => {
    const { service, campaignsModel } = makeService();
    await expect(
      service.launch(ORG_ID, CID, { startAt: iso(NOW - 3 * DAY), endAt: iso(NOW - HOUR) }),
    ).rejects.toThrow('End date/time must be in the future');
    expect(campaignsModel.updateOne).not.toHaveBeenCalled();
  });

  it.each([
    ['end == start', iso(NOW + DAY), iso(NOW + DAY), 'End date/time must be after start date/time'],
    ['end < start', iso(NOW + 2 * DAY), iso(NOW + DAY), 'End date/time must be after start date/time'],
    ['malformed start', 'garbage', iso(NOW + DAY), 'Start date/time is invalid'],
    ['malformed end', iso(NOW), 'garbage', 'End date/time is invalid'],
  ])('G: rejects %s and writes nothing', async (_label, startAt, endAt, message) => {
    const { service, campaignsModel, docs } = makeService();
    const attempt = service.launch(ORG_ID, CID, { startAt, endAt });
    await expect(attempt).rejects.toBeInstanceOf(BadRequestException);
    await expect(attempt).rejects.toThrow(message);
    expect(campaignsModel.updateOne).not.toHaveBeenCalled();
    expect(docs[0].save).not.toHaveBeenCalled();
  });
});

describe('CampaignsService reads — effective status and soft activation (no scheduler)', () => {
  const start = NOW + DAY;
  const end = NOW + 10 * DAY;
  const stored = () => campaignDoc({ status: 'scheduled', startAt: new Date(start), endAt: new Date(end) });

  it('F: scheduled before start, ongoing after, completed after end — same stored row, no relaunch', async () => {
    const { service, campaignsModel, sessionsModel, campaign } = makeService({ campaign: stored() });

    expect((await service.getOne(ORG_ID, CID)).status).toBe('scheduled');
    expect(campaignsModel.updateOne).not.toHaveBeenCalled(); // nothing stale yet

    clock = start + 1;
    expect((await service.getOne(ORG_ID, CID)).status).toBe('ongoing');
    // The stale stored status is healed, guarded by the old value so it cannot clobber a newer write.
    const [filter, update] = campaignsModel.updateOne.mock.calls[0] as [
      { _id: unknown; orgId: Types.ObjectId; status: string },
      { $set: { status: string } },
    ];
    expect(filter).toMatchObject({ _id: campaign._id, status: 'scheduled' });
    expect(filter.orgId.toString()).toBe(ORG_ID);
    expect(update).toEqual({ $set: { status: 'ongoing' } });

    // Due child sessions are soft-activated (org-scoped), as employees' reads already do.
    const [sessFilter, sessUpdate] = sessionsModel.updateMany.mock.calls.at(-1) as [
      { orgId: Types.ObjectId; campaignId: { $in: unknown[] }; status: string; startAt: { $lte: Date } },
      unknown,
    ];
    expect(sessFilter.orgId.toString()).toBe(ORG_ID);
    expect(sessFilter.campaignId.$in).toEqual([campaign._id]);
    expect(sessFilter.status).toBe('scheduled');
    expect(sessFilter.startAt.$lte.getTime()).toBe(start + 1);
    expect(sessUpdate).toEqual({ $set: { status: 'ongoing' } });

    clock = end;
    expect((await service.getOne(ORG_ID, CID)).status).toBe('completed');
  });

  it('a failed persistence write never leaks a wrong status or fails the read', async () => {
    const { service, campaignsModel } = makeService({ campaign: stored() });
    campaignsModel.updateOne.mockRejectedValue(new Error('mongo down'));
    clock = start + HOUR;
    await expect(service.getOne(ORG_ID, CID)).resolves.toMatchObject({ status: 'ongoing' });
  });

  it('I: board — each campaign lands in the right filter, and moves once its start time passes', async () => {
    const mk = (status: string, s: number | null, e: number | null) =>
      campaignDoc({ status, startAt: s === null ? null : new Date(s), endAt: e === null ? null : new Date(e) });
    const futureOne = mk('scheduled', NOW + DAY, NOW + 9 * DAY);
    const dueSoon = mk('scheduled', NOW + 2 * HOUR, NOW + 9 * DAY);
    const running = mk('ongoing', NOW - DAY, NOW + 9 * DAY);
    const stale = mk('ongoing', NOW + 3 * DAY, NOW + 9 * DAY); // wrongly stored as ongoing
    const draft = mk('draft', NOW + DAY, NOW + 9 * DAY);
    const done = mk('completed', NOW - 9 * DAY, NOW - DAY);
    const archived = mk('archived', NOW - 9 * DAY, NOW - DAY);
    const all = [futureOne, dueSoon, running, stale, draft, done, archived];
    const { service } = makeService({ campaigns: all });
    const statusOf = (res: Awaited<ReturnType<CampaignsService['list']>>) =>
      Object.fromEntries(res.items.map((i) => [i.id, i.status]));
    const id = (d: CampaignDoc) => String(d._id);

    const before = statusOf(await service.list(ORG_ID));
    expect(before).toEqual({
      [id(futureOne)]: 'scheduled',
      [id(dueSoon)]: 'scheduled',
      [id(running)]: 'ongoing',
      [id(stale)]: 'scheduled', // wrong stored value never reaches the board
      [id(draft)]: 'draft',
      [id(done)]: 'completed',
      [id(archived)]: 'archived',
    });

    clock = NOW + 2 * HOUR; // dueSoon's start time arrives
    const after = statusOf(await service.list(ORG_ID));
    expect(after[id(dueSoon)]).toBe('ongoing');
    expect(after[id(futureOne)]).toBe('scheduled');
  });

  it('list and getOne agree on status for the same instant', async () => {
    clock = start + 5;
    const doc = stored();
    const { service } = makeService({ campaign: doc, campaigns: [doc] });
    const listed = (await service.list(ORG_ID)).items[0].status;
    expect(listed).toBe((await service.getOne(ORG_ID, CID)).status);
  });

  it('drafts and archived campaigns are never touched by soft activation', async () => {
    const draft = campaignDoc({ status: 'draft', startAt: new Date(NOW - DAY), endAt: new Date(NOW + DAY) });
    const { service, campaignsModel, sessionsModel } = makeService({ campaign: draft });
    expect((await service.getOne(ORG_ID, CID)).status).toBe('draft');
    expect(campaignsModel.updateOne).not.toHaveBeenCalled();
    expect(sessionsModel.updateMany).not.toHaveBeenCalled();
  });
});

describe('CampaignsService.update — window and status guards', () => {
  function makeUpdate(existing: CampaignDoc) {
    const made = makeService({ campaign: existing });
    jest.spyOn(made.service, 'getOne').mockResolvedValue({} as never);
    return made;
  }

  it('rejects a PATCH that would leave end <= start (using the stored bound for the other side)', async () => {
    const { service, campaignsModel } = makeUpdate(
      campaignDoc({ startAt: new Date(NOW + DAY), endAt: new Date(NOW + 5 * DAY) }),
    );
    await expect(service.update(ORG_ID, CID, { endAt: iso(NOW) })).rejects.toThrow(
      'End date/time must be after start date/time',
    );
    expect(campaignsModel.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('refuses to set scheduled/ongoing by hand without a window', async () => {
    const { service, campaignsModel } = makeUpdate(campaignDoc());
    await expect(service.update(ORG_ID, CID, { status: 'ongoing' })).rejects.toThrow(
      'start and end date/time are required',
    );
    expect(campaignsModel.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it.each([
    ['ongoing', NOW + DAY, 'scheduled'], // hand-written "ongoing" with a future start is corrected
    ['scheduled', NOW - DAY, 'ongoing'], // and "scheduled" with a started window too
  ] as const)('PATCH status %s is resolved against the window → %s', async (requested, startMs, expected) => {
    const { service, campaignsModel } = makeUpdate(campaignDoc());
    await service.update(ORG_ID, CID, {
      status: requested,
      startAt: iso(startMs),
      endAt: iso(NOW + 10 * DAY),
    });
    const set = (campaignsModel.findOneAndUpdate.mock.calls[0][1] as { $set: { status: string } }).$set;
    expect(set.status).toBe(expected);
  });

  it('non-launch statuses (draft/completed/archived) are written as given', async () => {
    const { service, campaignsModel } = makeUpdate(campaignDoc());
    await service.update(ORG_ID, CID, { status: 'archived' });
    expect((campaignsModel.findOneAndUpdate.mock.calls[0][1] as { $set: { status: string } }).$set.status).toBe(
      'archived',
    );
  });

  it('404s for a campaign outside the caller org when a window is patched', async () => {
    const { service, campaignsModel } = makeUpdate(campaignDoc());
    campaignsModel.findOne.mockReturnValue(leanChain(null));
    await expect(service.update(ORG_ID, CID, { startAt: iso(NOW) })).rejects.toThrow('Program not found');
  });
});

describe('CampaignsService.create — planned window', () => {
  it('rejects a draft whose planned end is not after its start', async () => {
    const { service } = makeService();
    await expect(
      service.create(
        { userId: USER_ID, orgId: ORG_ID, name: 'T' },
        { title: 't', type: 'independent', objective: 'o', startAt: iso(NOW + DAY), endAt: iso(NOW) },
      ),
    ).rejects.toThrow('End date/time must be after start date/time');
  });
});
