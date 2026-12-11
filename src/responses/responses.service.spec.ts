import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { Types } from 'mongoose';
import { SessionsService } from '../sessions/sessions.service';
import { ResponsesService } from './responses.service';

const ORG = new Types.ObjectId().toString();
const SESSION = new Types.ObjectId().toString();
const EMPLOYEE = new Types.ObjectId().toString();
const actor = { userId: EMPLOYEE, orgId: ORG };
const dto = { answers: [{ topicId: 't1', text: ' fine ' }] };

function makeService(sessionDoc: Record<string, unknown>, progress?: Record<string, number>) {
  const sessionsService = {
    softActivateIfDue: jest.fn().mockResolvedValue({
      id: SESSION,
      orgId: ORG,
      status: 'ongoing',
      participantIds: [],
      assignedUserIds: [],
      ...sessionDoc,
    }),
    acceptingResponses: jest.fn().mockReturnValue(true),
    notAcceptingReason: jest.fn().mockReturnValue(null),
    isUserAssigned: SessionsService.prototype.isUserAssigned,
  };
  const sessionDocForBump = {
    progress: { invited: 4, completed: 1, percent: 25, health: 'behind', ...progress },
    status: 'ongoing',
    save: jest.fn().mockResolvedValue(undefined),
  };
  const sessions = { findById: jest.fn().mockResolvedValue(sessionDocForBump) };
  const responses = {
    findOne: jest.fn().mockResolvedValue(null),
    create: jest.fn().mockImplementation(async (d: Record<string, unknown>) => ({
      toObject: () => ({ _id: new Types.ObjectId(), ...d }),
    })),
  };
  const service = new ResponsesService(
    responses as never,
    sessions as never,
    sessionsService as never,
  );
  return { service, responses, sessionDocForBump };
}

describe('ResponsesService.submit', () => {
  it('accepts an assigned user and bumps board progress', async () => {
    const { service, sessionDocForBump } = makeService({ assignedUserIds: [EMPLOYEE] });

    await service.submit(SESSION, actor, dto);

    expect(sessionDocForBump.progress).toEqual({
      invited: 4,
      completed: 2,
      percent: 50,
      health: 'on_track',
    });
    expect(sessionDocForBump.save).toHaveBeenCalled();
  });

  it('marks the session completed when the last invitee submits', async () => {
    const { service, sessionDocForBump } = makeService(
      { assignedUserIds: [EMPLOYEE] },
      { invited: 2, completed: 1, percent: 50 },
    );

    await service.submit(SESSION, actor, dto);

    expect(sessionDocForBump.progress.percent).toBe(100);
    expect(sessionDocForBump.progress.health).toBe('done');
    expect(sessionDocForBump.status).toBe('completed');
  });

  it('rejects a user who is not assigned (Contact ids in participantIds do not count)', async () => {
    const { service, responses } = makeService({
      assignedUserIds: [],
      participantIds: [new Types.ObjectId().toString()],
    });

    await expect(service.submit(SESSION, actor, dto)).rejects.toBeInstanceOf(ForbiddenException);
    expect(responses.create).not.toHaveBeenCalled();
  });
});

describe('ResponsesService.submit — soft activation of scheduled sessions', () => {
  const HOUR = 60 * 60 * 1000;

  /** Real SessionsService over a mocked model, so softActivateIfDue/acceptingResponses really run. */
  function makeWithScheduledSession(startAt: Date) {
    const doc: Record<string, unknown> & { save: jest.Mock; toObject: () => unknown } = {
      _id: new Types.ObjectId(SESSION),
      orgId: new Types.ObjectId(ORG),
      title: 'Scheduled check-in',
      type: 'one_on_one',
      status: 'scheduled',
      startAt,
      endAt: new Date(Date.now() + 24 * HOUR),
      createdBy: new Types.ObjectId(),
      createdByName: 'HR',
      campaignId: null,
      progress: { invited: 5, completed: 0, percent: 0, health: 'behind' },
      favorite: false,
      topics: [],
      participantIds: [],
      assignedUserIds: [EMPLOYEE],
      save: jest.fn().mockResolvedValue(undefined),
      toObject() {
        const { save: _s, toObject: _t, ...rest } = doc;
        void _s;
        void _t;
        return rest;
      },
    };
    const sessionModel = {
      findById: jest.fn().mockImplementation(async () => doc),
    };
    const sessionsService = new SessionsService(
      sessionModel as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    const responses = {
      findOne: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockImplementation(async (d: Record<string, unknown>) => ({
        toObject: () => ({ _id: new Types.ObjectId(), ...d }),
      })),
    };
    const service = new ResponsesService(responses as never, sessionModel as never, sessionsService);
    return { service, doc, responses };
  }

  it('activates a scheduled session whose startAt has passed, then accepts the response', async () => {
    const { service, doc, responses } = makeWithScheduledSession(new Date(Date.now() - HOUR));

    await expect(service.submit(SESSION, actor, dto)).resolves.toMatchObject({ sessionId: SESSION });

    expect(responses.create).toHaveBeenCalledTimes(1);
    expect(doc.status).toBe('ongoing');
  });

  it('still rejects with "has not started yet" when startAt is in the future', async () => {
    const { service, doc, responses } = makeWithScheduledSession(new Date(Date.now() + HOUR));

    await expect(service.submit(SESSION, actor, dto)).rejects.toThrow('Session has not started yet');

    expect(responses.create).not.toHaveBeenCalled();
    expect(doc.status).toBe('scheduled');
  });
});

describe('ResponsesService.submit — only sessions accepting responses take submissions', () => {
  const HOUR = 60 * 60 * 1000;

  function makeWithSession(overrides: Record<string, unknown>) {
    const doc: Record<string, unknown> & { save: jest.Mock; toObject: () => unknown } = {
      _id: new Types.ObjectId(SESSION),
      orgId: new Types.ObjectId(ORG),
      title: 'Survey',
      type: 'survey',
      status: 'ongoing',
      startAt: new Date(Date.now() - HOUR),
      endAt: new Date(Date.now() + HOUR),
      createdBy: new Types.ObjectId(),
      createdByName: 'HR',
      campaignId: null,
      progress: { invited: 4, completed: 1, percent: 25, health: 'behind' },
      favorite: false,
      topics: [],
      participantIds: [],
      assignedUserIds: [EMPLOYEE],
      ...overrides,
      save: jest.fn().mockResolvedValue(undefined),
      toObject() {
        const { save: _s, toObject: _t, ...rest } = doc;
        void _s;
        void _t;
        return rest;
      },
    };
    const sessionModel = { findById: jest.fn().mockImplementation(async () => doc) };
    // Real SessionsService so the real lifecycle rules run.
    const sessionsService = new SessionsService(
      sessionModel as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    const responses = {
      findOne: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockImplementation(async (d: Record<string, unknown>) => ({
        toObject: () => ({ _id: new Types.ObjectId(), ...d }),
      })),
    };
    const service = new ResponsesService(responses as never, sessionModel as never, sessionsService);
    return { service, doc, responses };
  }

  async function expectRejected(
    overrides: Record<string, unknown>,
    message: RegExp,
  ) {
    const { service, doc, responses } = makeWithSession(overrides);
    const progressBefore = JSON.stringify(doc.progress);
    const statusBefore = doc.status;
    await expect(service.submit(SESSION, actor, dto)).rejects.toThrow(message);
    await expect(service.submit(SESSION, actor, dto)).rejects.toBeInstanceOf(BadRequestException);
    expect(responses.create).not.toHaveBeenCalled();
    expect(JSON.stringify(doc.progress)).toBe(progressBefore);
    expect(doc.status).toBe(statusBefore);
    expect(doc.save).not.toHaveBeenCalled();
  }

  it('rejects a draft session without creating a response or touching progress', async () => {
    await expectRejected({ status: 'draft', startAt: null, endAt: null }, /draft/i);
  });

  it('rejects a future scheduled session with a "not started yet" message', async () => {
    await expectRejected(
      { status: 'scheduled', startAt: new Date(Date.now() + HOUR) },
      /not started yet/i,
    );
  });

  it('rejects a scheduled session with no start time (never soft-activated)', async () => {
    await expectRejected({ status: 'scheduled', startAt: null }, /not started yet/i);
  });

  it('rejects completed and archived sessions as closed', async () => {
    await expectRejected({ status: 'completed' }, /closed/i);
    await expectRejected({ status: 'archived' }, /closed/i);
  });

  it('rejects an ongoing session whose end time has passed', async () => {
    await expectRejected({ endAt: new Date(Date.now() - 60_000) }, /ended/i);
  });

  it('accepts an ongoing session inside its window and bumps progress', async () => {
    const { service, doc, responses } = makeWithSession({});
    await expect(service.submit(SESSION, actor, dto)).resolves.toMatchObject({ sessionId: SESSION });
    expect(responses.create).toHaveBeenCalledTimes(1);
    expect((doc.progress as { completed: number }).completed).toBe(2);
  });

  it('accepts a scheduled session whose start has passed (soft-activated)', async () => {
    const { service, doc, responses } = makeWithSession({
      status: 'scheduled',
      startAt: new Date(Date.now() - HOUR),
    });
    await expect(service.submit(SESSION, actor, dto)).resolves.toBeDefined();
    expect(doc.status).toBe('ongoing');
    expect(responses.create).toHaveBeenCalledTimes(1);
  });
});
