import { Model, Types } from 'mongoose';
import { AiService } from '../ai/ai.service';
import { CampaignDocument, SessionDocument } from '../schemas/session.schema';
import { SessionTemplateDocument } from '../schemas/session-template.schema';
import { CampaignsService } from './campaigns.service';
import type { CreateCampaignDto } from './dto/campaign.dto';

const ORG_ID = new Types.ObjectId().toString();
const USER_ID = new Types.ObjectId().toString();
const ACTOR = { userId: USER_ID, orgId: ORG_ID, name: 'Tester' };

function leanChain<T>(value: T) {
  return { lean: jest.fn().mockResolvedValue(value) };
}

function sortLeanChain<T>(value: T) {
  return { sort: jest.fn().mockReturnValue(leanChain(value)) };
}

function makeService() {
  const campaignId = new Types.ObjectId();
  const campaigns = {
    create: jest.fn().mockResolvedValue({ _id: campaignId }),
    updateOne: jest.fn().mockResolvedValue({}),
    deleteOne: jest.fn().mockResolvedValue({}),
    findOne: jest.fn(),
  };
  const sessions = {
    insertMany: jest.fn().mockResolvedValue([]),
    deleteMany: jest.fn().mockResolvedValue({}),
    find: jest.fn(),
  };
  const templates = { findOne: jest.fn() };
  const ai = { generateTopics: jest.fn() };
  const service = new CampaignsService(
    campaigns as unknown as Model<CampaignDocument>,
    sessions as unknown as Model<SessionDocument>,
    templates as unknown as Model<SessionTemplateDocument>,
    ai as unknown as AiService,
  );
  // Reads after create: rollup (lean) then getOne (campaign + sorted sessions).
  sessions.find.mockImplementation(() => ({
    ...leanChain([]),
    ...sortLeanChain([]),
  }));
  campaigns.findOne.mockReturnValue(
    leanChain({
      _id: campaignId,
      orgId: new Types.ObjectId(ORG_ID),
      title: 'T',
      type: 'independent',
      status: 'draft',
      createdBy: new Types.ObjectId(USER_ID),
    }),
  );
  return { service, campaigns, sessions, campaignId, ai };
}

/** Recurring programs require a cadence and an end date. */
const RECURRING = { cadence: 'weekly', recurrenceEndAt: '2099-01-01T00:00:00.000Z' } as const;

function dto(overrides: Partial<CreateCampaignDto> = {}): CreateCampaignDto {
  return {
    title: 'Pulse',
    type: 'independent',
    objective: 'Learn things',
    ...overrides,
  };
}

describe('CampaignsService.create — independent', () => {
  it('creates exactly two child sessions bound to the campaign and org', async () => {
    const { service, campaigns, sessions, campaignId } = makeService();

    await service.create(ACTOR, dto({ sessionCount: 2 }));

    expect(sessions.insertMany).toHaveBeenCalledTimes(1);
    const docs = sessions.insertMany.mock.calls[0][0] as Array<Record<string, unknown>>;
    expect(docs).toHaveLength(2);
    for (const d of docs) {
      expect(d.campaignId).toBe(campaignId);
      expect((d.orgId as Types.ObjectId).toString()).toBe(ORG_ID);
      expect(d.status).toBe('draft');
      expect(d.wizardStep).toBe('schedule');
    }
    expect(docs.map((d) => d.title)).toEqual(['Pulse — Session 1', 'Pulse — Session 2']);
    expect(campaigns.create.mock.calls[0][0].sessionsTotal).toBe(2);
  });

  it('runs sessions side by side (same window), not as a staggered sequence', async () => {
    const { service, sessions } = makeService();

    await service.create(ACTOR, dto({ sessionCount: 2, startAt: '2030-01-01T00:00:00.000Z' }));

    const docs = sessions.insertMany.mock.calls[0][0] as Array<{ startAt: Date; endAt: Date }>;
    expect(docs[0].startAt.getTime()).toBe(docs[1].startAt.getTime());
    expect(docs[0].endAt.getTime()).toBe(docs[1].endAt.getTime());
  });

  it('does not apply linked behaviour even if linked fields are sent', async () => {
    const { service, campaigns } = makeService();

    await service.create(
      ACTOR,
      dto({
        sessionCount: 2,
        masterPrompt: 'ignore me',
        linkedSequence: [{ title: 'a' }, { title: 'b' }, { title: 'c' }],
      }),
    );

    const created = campaigns.create.mock.calls[0][0];
    expect(created.masterPrompt).toBeNull();
    expect(created.linkedSequence).toEqual([]);
    expect(created.sessionsTotal).toBe(2);
  });

  it('keeps the one-session default and plain title for existing clients', async () => {
    const { service, sessions } = makeService();

    await service.create(ACTOR, dto());

    const docs = sessions.insertMany.mock.calls[0][0] as Array<{ title: string }>;
    expect(docs).toHaveLength(1);
    expect(docs[0].title).toBe('Pulse');
  });

  it('rolls back the campaign and any children, scoped by org, when child creation fails', async () => {
    const { service, campaigns, sessions, campaignId } = makeService();
    sessions.insertMany.mockRejectedValue(new Error('insert failed'));

    await expect(service.create(ACTOR, dto({ sessionCount: 2 }))).rejects.toThrow('insert failed');

    const orgFilter = (f: { orgId: Types.ObjectId }) => f.orgId.toString();
    const delSessions = sessions.deleteMany.mock.calls[0][0];
    expect(delSessions.campaignId).toBe(campaignId);
    expect(orgFilter(delSessions)).toBe(ORG_ID);
    const delCampaign = campaigns.deleteOne.mock.calls[0][0];
    expect(delCampaign._id).toBe(campaignId);
    expect(orgFilter(delCampaign)).toBe(ORG_ID);
  });

  it('still surfaces the original error if rollback itself fails', async () => {
    const { service, sessions } = makeService();
    sessions.insertMany.mockRejectedValue(new Error('insert failed'));
    sessions.deleteMany.mockRejectedValue(new Error('cleanup failed'));

    await expect(service.create(ACTOR, dto({ sessionCount: 2 }))).rejects.toThrow('insert failed');
  });
});

describe('CampaignsService.create — linked and recurring unchanged', () => {
  it('linked: one session per step, staggered, with masterPrompt kept', async () => {
    const { service, campaigns, sessions } = makeService();

    await service.create(
      ACTOR,
      dto({
        type: 'linked',
        masterPrompt: 'brief',
        linkedSequence: [{ title: 'One' }, { title: 'Two' }],
        startAt: '2030-01-01T00:00:00.000Z',
      }),
    );

    const docs = sessions.insertMany.mock.calls[0][0] as Array<{ title: string; startAt: Date }>;
    expect(docs.map((d) => d.title)).toEqual(['Pulse — One', 'Pulse — Two']);
    expect(docs[1].startAt.getTime()).toBeGreaterThan(docs[0].startAt.getTime());
    expect(campaigns.create.mock.calls[0][0].masterPrompt).toBe('brief');
  });

  it('linked: stores the exact masterPrompt, not a trimmed or altered copy', async () => {
    const { service, campaigns } = makeService();
    const brief = 'Understand culture.\nGather suggestions — "quotes" & ümlauts.';

    await service.create(ACTOR, dto({ type: 'linked', masterPrompt: brief }));

    expect(campaigns.create.mock.calls[0][0].masterPrompt).toBe(brief);
  });

  it.each([undefined, null, '', '   \n\t '])(
    'linked: rejects a missing or blank masterPrompt (%j) before writing anything',
    async (masterPrompt) => {
      const { service, campaigns, sessions } = makeService();

      await expect(
        service.create(ACTOR, dto({ type: 'linked', masterPrompt })),
      ).rejects.toThrow('Master Prompt is required');

      expect(campaigns.create).not.toHaveBeenCalled();
      expect(sessions.insertMany).not.toHaveBeenCalled();
    },
  );

  it('linked: pins each step to the id of the session created for it, in step order', async () => {
    const { service, campaigns, sessions } = makeService();

    await service.create(
      ACTOR,
      dto({
        type: 'linked',
        masterPrompt: 'brief',
        // Sent out of order: "Two" has order 2 but is listed first.
        linkedSequence: [
          { id: 'b', title: 'Two', order: 2 },
          { id: 'a', title: 'One', order: 1 },
        ],
      }),
    );

    const docs = sessions.insertMany.mock.calls[0][0] as Array<{ _id: Types.ObjectId; title: string }>;
    const steps = campaigns.create.mock.calls[0][0].linkedSequence as Array<{
      id: string;
      sessionId: Types.ObjectId;
    }>;
    const sessionFor = (stepId: string) =>
      docs.find((d) => d._id.equals(steps.find((s) => s.id === stepId)!.sessionId));
    expect(sessionFor('a')?.title).toBe('Pulse — One');
    expect(sessionFor('b')?.title).toBe('Pulse — Two');
  });

  it('non-linked campaigns store no step links', async () => {
    const { service, campaigns } = makeService();
    await service.create(ACTOR, dto({ type: 'recurring', ...RECURRING }));
    expect(campaigns.create.mock.calls[0][0].linkedSequence).toEqual([]);
  });

  it('recurring: defaults to three staggered rounds', async () => {
    const { service, sessions } = makeService();

    await service.create(ACTOR, dto({ type: 'recurring', ...RECURRING }));

    const docs = sessions.insertMany.mock.calls[0][0] as Array<{ title: string; startAt: Date }>;
    expect(docs.map((d) => d.title)).toEqual([
      'Pulse — Round 1',
      'Pulse — Round 2',
      'Pulse — Round 3',
    ]);
    expect(docs[2].startAt.getTime()).toBeGreaterThan(docs[1].startAt.getTime());
  });
});

describe('CampaignsService.launch', () => {
  function makeLaunchService(type: 'independent' | 'linked') {
    const { service, campaigns, sessions, campaignId } = makeService();
    const mkSession = (n: number) => ({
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
    });
    const docs = [mkSession(1), mkSession(2)];
    // find().sort() is awaited directly by launch() and chained to .lean() by getOne().
    const sorted = () => Object.assign(Promise.resolve(docs), { lean: () => Promise.resolve(docs) });
    sessions.find.mockImplementation(() => ({
      lean: () => Promise.resolve(docs),
      sort: sorted,
    }));
    campaigns.findOne.mockReturnValue(
      leanChain({
        _id: campaignId,
        orgId: new Types.ObjectId(ORG_ID),
        title: 'T',
        type,
        status: 'draft',
        sessionsTotal: 2,
        createdBy: new Types.ObjectId(USER_ID),
      }),
    );
    return { service, docs };
  }

  const window = {
    startAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    endAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
  };

  it('independent: every child session opens in the same window and goes ongoing', async () => {
    const { service, docs } = makeLaunchService('independent');

    await service.launch(ORG_ID, new Types.ObjectId().toString(), window);

    expect(docs[0].status).toBe('ongoing');
    expect(docs[1].status).toBe('ongoing');
    expect((docs[1].startAt as unknown as Date).getTime()).toBe(
      (docs[0].startAt as unknown as Date).getTime(),
    );
    expect(docs[0].save).toHaveBeenCalled();
    expect(docs[1].save).toHaveBeenCalled();
  });

  it('linked: second session is still scheduled later (unchanged behaviour)', async () => {
    const { service, docs } = makeLaunchService('linked');

    await service.launch(ORG_ID, new Types.ObjectId().toString(), window);

    expect(docs[0].status).toBe('ongoing');
    expect(docs[1].status).toBe('scheduled');
    expect((docs[1].startAt as unknown as Date).getTime()).toBeGreaterThan(
      (docs[0].startAt as unknown as Date).getTime(),
    );
  });
});

describe('CampaignsService.create — independent session names', () => {
  it('stores each custom name as its own Session title under the same campaign and org', async () => {
    const { service, campaigns, sessions, campaignId } = makeService();

    await service.create(
      ACTOR,
      dto({
        title: 'Q4 Employee Feedback',
        sessionCount: 2,
        sessionTitles: ['Employee Satisfaction Survey', '  Manager Feedback Survey '],
      }),
    );

    const docs = sessions.insertMany.mock.calls[0][0] as Array<Record<string, unknown>>;
    expect(docs.map((d) => d.title)).toEqual([
      'Employee Satisfaction Survey',
      'Manager Feedback Survey',
    ]);
    for (const d of docs) {
      expect(d.campaignId).toBe(campaignId);
      expect((d.orgId as Types.ObjectId).toString()).toBe(ORG_ID);
    }
    expect(campaigns.create.mock.calls[0][0].title).toBe('Q4 Employee Feedback');
    expect(campaigns.create.mock.calls[0][0].sessionsTotal).toBe(2);
  });

  it('rejects a blank session name without creating anything', async () => {
    const { service, campaigns, sessions } = makeService();

    await expect(
      service.create(ACTOR, dto({ sessionCount: 2, sessionTitles: ['Only one', '   '] })),
    ).rejects.toThrow('Each session requires a name');
    expect(campaigns.create).not.toHaveBeenCalled();
    expect(sessions.insertMany).not.toHaveBeenCalled();
  });

  it('rejects names that do not match the session count', async () => {
    const { service, campaigns } = makeService();

    await expect(
      service.create(ACTOR, dto({ sessionCount: 3, sessionTitles: ['A', 'B'] })),
    ).rejects.toThrow('must match');
    expect(campaigns.create).not.toHaveBeenCalled();
  });

  it('ignores sessionTitles on linked and recurring campaigns', async () => {
    const { service, sessions } = makeService();

    await service.create(ACTOR, dto({ type: 'recurring', ...RECURRING, sessionTitles: ['X', 'Y'] }));

    const docs = sessions.insertMany.mock.calls[0][0] as Array<{ title: string }>;
    expect(docs.map((d) => d.title)).toEqual([
      'Pulse — Round 1',
      'Pulse — Round 2',
      'Pulse — Round 3',
    ]);
  });
});

describe('CampaignsService.update — masterPrompt and step links', () => {
  function makeUpdateService(existing: Record<string, unknown> | null) {
    const { service, campaigns } = makeService();
    const findOneAndUpdate = jest.fn().mockReturnValue(leanChain({ _id: 'x' }));
    (campaigns as Record<string, unknown>).findOneAndUpdate = findOneAndUpdate;
    campaigns.findOne.mockReturnValue(leanChain(existing));
    jest.spyOn(service, 'getOne').mockResolvedValue({} as never);
    return { service, campaigns, findOneAndUpdate };
  }
  const linkedDoc = (extra: Record<string, unknown> = {}) => ({
    _id: new Types.ObjectId(),
    orgId: new Types.ObjectId(ORG_ID),
    type: 'linked',
    ...extra,
  });

  it('saves a new masterPrompt on a linked program, scoped by org', async () => {
    const { service, campaigns, findOneAndUpdate } = makeUpdateService(linkedDoc());

    await service.update(ORG_ID, 'cid', { masterPrompt: 'New brief' });

    expect((campaigns.findOne.mock.calls[0][0].orgId as Types.ObjectId).toString()).toBe(ORG_ID);
    expect(findOneAndUpdate.mock.calls[0][1]).toEqual({ $set: { masterPrompt: 'New brief' } });
  });

  it.each(['', '  ', null])('rejects blanking a linked masterPrompt (%j)', async (masterPrompt) => {
    const { service, findOneAndUpdate } = makeUpdateService(linkedDoc());
    await expect(service.update(ORG_ID, 'cid', { masterPrompt })).rejects.toThrow(
      'Master Prompt is required',
    );
    expect(findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('rejects a masterPrompt on a non-linked program', async () => {
    const { service, findOneAndUpdate } = makeUpdateService(linkedDoc({ type: 'independent' }));
    await expect(service.update(ORG_ID, 'cid', { masterPrompt: 'x' })).rejects.toThrow(
      'only applies to linked',
    );
    expect(findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('404s when the program is not in the caller org', async () => {
    const { service } = makeUpdateService(null);
    await expect(service.update(ORG_ID, 'cid', { masterPrompt: 'x' })).rejects.toThrow(
      'Program not found',
    );
  });

  it('keeps the step→session link when the sequence is edited', async () => {
    const sid = new Types.ObjectId();
    const { service, findOneAndUpdate } = makeUpdateService(
      linkedDoc({ linkedSequence: [{ id: 'step1', title: 'One', order: 1, sessionId: sid }] }),
    );

    await service.update(ORG_ID, 'cid', {
      linkedSequence: [{ id: 'step1', title: 'One (renamed)', order: 1 }, { title: 'New' }],
    });

    const steps = findOneAndUpdate.mock.calls[0][1].$set.linkedSequence;
    expect(steps[0]).toMatchObject({ id: 'step1', title: 'One (renamed)', order: 1, sessionId: sid });
    expect(steps[1].sessionId).toBeNull();
  });

  it('keeps the AI-drafted marker when a step is renamed, so Step 1 is never drafted twice', async () => {
    const drafted = new Date('2030-01-01T00:00:00.000Z');
    const { service, findOneAndUpdate } = makeUpdateService(
      linkedDoc({
        linkedSequence: [
          { id: 'step1', title: 'One', order: 1, sessionId: new Types.ObjectId(), aiDraftedAt: drafted },
        ],
      }),
    );

    await service.update(ORG_ID, 'cid', {
      linkedSequence: [{ id: 'step1', title: 'Renamed', order: 1 }],
    });

    expect(findOneAndUpdate.mock.calls[0][1].$set.linkedSequence[0].aiDraftedAt).toBe(drafted);
  });
});

describe('CampaignsService.generateStep1', () => {
  const STEP1_SESSION = new Types.ObjectId();
  const STEP2_SESSION = new Types.ObjectId();
  const BRIEF = 'Learn what blocks onboarding.';
  const openAi = (titles: string[]) => ({
    source: 'openai' as const,
    topics: titles.map((title, i) => ({ id: `u${i}`, title, order: i + 1 })),
  });

  function setup(
    overrides: {
      campaign?: Record<string, unknown> | null;
      session?: Record<string, unknown> | null;
    } = {},
  ) {
    const base = makeService();
    const campaignDoc =
      overrides.campaign === null
        ? null
        : {
            _id: base.campaignId,
            orgId: new Types.ObjectId(ORG_ID),
            type: 'linked',
            masterPrompt: BRIEF,
            // Deliberately stored out of order: Step 1 is the lowest `order`, not index 0.
            linkedSequence: [
              { id: 'b', title: 'Two', order: 2, sessionId: STEP2_SESSION },
              { id: 'a', title: 'One', order: 1, sessionId: STEP1_SESSION },
            ],
            ...(overrides.campaign ?? {}),
          };
    const sessionDoc =
      overrides.session === null
        ? null
        : {
            _id: STEP1_SESSION,
            orgId: new Types.ObjectId(ORG_ID),
            campaignId: base.campaignId,
            title: 'Pulse — One',
            type: 'survey',
            status: 'draft',
            tone: null,
            createdBy: new Types.ObjectId(USER_ID),
            ...(overrides.session ?? {}),
          };
    base.campaigns.findOne.mockReturnValue(leanChain(campaignDoc));
    const sessionsFindOne = jest.fn().mockReturnValue(leanChain(sessionDoc));
    (base.sessions as Record<string, unknown>).findOne = sessionsFindOne;
    const findOneAndUpdate = jest
      .fn()
      .mockReturnValue(leanChain({ ...sessionDoc, topics: [], goalPrompt: BRIEF, wizardStep: 'verify' }));
    (base.sessions as Record<string, unknown>).findOneAndUpdate = findOneAndUpdate;
    base.campaigns.updateOne.mockResolvedValue({ matchedCount: 1 });
    jest.spyOn(base.service, 'getOne').mockResolvedValue({ id: 'camp' } as never);
    base.ai.generateTopics.mockResolvedValue(openAi(['Q1', 'Q2', 'Q3', 'Q4', 'Q5']));
    return { ...base, findOneAndUpdate, sessionsFindOne };
  }
  const run = (s: ReturnType<typeof setup>) =>
    s.service.generateStep1({ orgId: ORG_ID, roleId: 'role-1' }, String(s.campaignId));

  it('drafts only Step 1: sends the masterPrompt to AI and writes into the Step 1 session only', async () => {
    const s = setup();

    const res = await run(s);

    expect(res.generated).toBe(true);
    expect(s.ai.generateTopics).toHaveBeenCalledTimes(1);
    const [input, org, role, opts] = s.ai.generateTopics.mock.calls[0];
    expect(input).toMatchObject({ goalPrompt: BRIEF, type: 'survey', title: 'Pulse — One' });
    expect(org).toBe(ORG_ID);
    expect(role).toBe('role-1');
    expect(opts.timeoutMs).toBeGreaterThan(0);

    expect(s.findOneAndUpdate).toHaveBeenCalledTimes(1);
    const [filter, update] = s.findOneAndUpdate.mock.calls[0];
    expect(filter._id).toBe(STEP1_SESSION); // never STEP2_SESSION
    expect(filter.campaignId).toBe(s.campaignId);
    expect(filter.orgId.toString()).toBe(ORG_ID);
    expect(filter.status).toBe('draft');
    expect(update.$set.goalPrompt).toBe(BRIEF);
    expect(update.$set.topics.map((t: { title: string }) => t.title)).toEqual([
      'Q1',
      'Q2',
      'Q3',
      'Q4',
      'Q5',
    ]);
    expect(update.$set.topics.map((t: { order: number }) => t.order)).toEqual([1, 2, 3, 4, 5]);
    expect(update.$set.wizardStep).toBe('verify');
    expect(update.$set).not.toHaveProperty('status'); // stays a draft; never launched
  });

  it('is idempotent: an already-drafted Step 1 returns the saved draft without calling AI', async () => {
    const s = setup({
      campaign: {
        linkedSequence: [
          { id: 'a', title: 'One', order: 1, sessionId: STEP1_SESSION, aiDraftedAt: new Date() },
          { id: 'b', title: 'Two', order: 2, sessionId: STEP2_SESSION },
        ],
      },
    });

    const res = await run(s);

    expect(res.generated).toBe(false);
    expect(s.ai.generateTopics).not.toHaveBeenCalled();
    expect(s.findOneAndUpdate).not.toHaveBeenCalled();
    expect(s.campaigns.updateOne).not.toHaveBeenCalled();
  });

  it('refuses a second concurrent request while the first holds the claim', async () => {
    const s = setup();
    s.campaigns.updateOne.mockResolvedValueOnce({ matchedCount: 0 });

    await expect(run(s)).rejects.toThrow('already being drafted');

    expect(s.ai.generateTopics).not.toHaveBeenCalled();
  });

  it('treats the heuristic (non-AI) fallback as a failure: nothing saved, claim released', async () => {
    const s = setup();
    s.ai.generateTopics.mockResolvedValue({
      source: 'heuristic',
      topics: [{ id: 'x', title: 'Canned', order: 1 }],
    });

    await expect(run(s)).rejects.toThrow('AI could not draft Step 1');

    expect(s.findOneAndUpdate).not.toHaveBeenCalled();
    const calls = s.campaigns.updateOne.mock.calls;
    expect(calls[calls.length - 1][1]).toEqual({
      $set: { 'linkedSequence.$[s].aiDraftClaimedAt': null },
    });
    expect(JSON.stringify(calls)).not.toContain('"linkedSequence.$[s].aiDraftedAt"');
  });

  it.each([
    ['AI throws (timeout/unavailable)', () => Promise.reject(new Error('aborted'))],
    ['AI returns no topics', () => Promise.resolve({ source: 'openai', topics: [] })],
    ['AI returns only blank titles', () => Promise.resolve(openAi(['', '   ']))],
  ])('%s → 503, nothing saved, retry stays possible', async (_name, impl) => {
    const s = setup();
    s.ai.generateTopics.mockImplementation(impl);

    await expect(run(s)).rejects.toThrow('AI could not draft Step 1');

    expect(s.findOneAndUpdate).not.toHaveBeenCalled();
    expect(s.campaigns.updateOne.mock.calls.at(-1)?.[1]).toEqual({
      $set: { 'linkedSequence.$[s].aiDraftClaimedAt': null },
    });
  });

  it('does not mark the step drafted if the session write fails', async () => {
    const s = setup();
    s.findOneAndUpdate.mockReturnValue(leanChain(null));

    await expect(run(s)).rejects.toThrow('AI could not draft Step 1');

    const setsDrafted = s.campaigns.updateOne.mock.calls.some((c) =>
      JSON.stringify(c[1]).includes('"linkedSequence.$[s].aiDraftedAt"'),
    );
    expect(setsDrafted).toBe(false);
  });

  it.each([
    ['campaign not in this org / missing', { campaign: null }, 'Program not found'],
    ['campaign not linked', { campaign: { type: 'independent' } }, 'Only linked'],
    ['missing masterPrompt', { campaign: { masterPrompt: '  ' } }, 'Master Prompt is required'],
    ['empty linkedSequence', { campaign: { linkedSequence: [] } }, 'no steps'],
    [
      'Step 1 not linked to a session (legacy campaign)',
      { campaign: { linkedSequence: [{ id: 'a', title: 'One', order: 1 }] } },
      'not linked to a session',
    ],
    ['Step 1 session missing', { session: null }, 'Step 1 session not found'],
    ['Step 1 session already launched', { session: { status: 'ongoing' } }, 'no longer a draft'],
  ])('rejects before calling AI: %s', async (_name, overrides, message) => {
    const s = setup(overrides as never);

    await expect(run(s)).rejects.toThrow(message);

    expect(s.ai.generateTopics).not.toHaveBeenCalled();
    expect(s.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('scopes the campaign lookup by org', async () => {
    const s = setup();
    await run(s);
    expect((s.campaigns.findOne.mock.calls[0][0].orgId as Types.ObjectId).toString()).toBe(ORG_ID);
  });
});
