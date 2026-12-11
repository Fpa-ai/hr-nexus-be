import { ConfigService } from '@nestjs/config';
import { Model, Types } from 'mongoose';
import { AiService } from '../ai/ai.service';
import { ContactsService } from '../contacts/contacts.service';
import { CampaignDocument, SessionDocument } from '../schemas/session.schema';
import { KnowledgeCollectionDocument } from '../schemas/knowledge-collection.schema';
import { SessionTemplateDocument } from '../schemas/session-template.schema';
import { SessionsService } from '../sessions/sessions.service';
import { TemplatesService } from '../templates/templates.service';
import { CampaignsService } from './campaigns.service';

/**
 * Task 22 / scenario H: employees join the child Sessions a campaign launch produces. This wires
 * the real CampaignsService.launch output into the real SessionsService join rules (no edits to
 * the Sessions module) and checks scheduled / ongoing / ended eligibility as the clock advances.
 */

const ORG = new Types.ObjectId();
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

/** Launch a one-session independent campaign and hand back its (mutable) child Session document. */
async function launchOne(window: { startAt: string; endAt: string }) {
  const session: Record<string, unknown> & { save: jest.Mock; toObject: () => unknown } = {
    _id: new Types.ObjectId(),
    orgId: ORG,
    title: 'S1',
    type: 'survey',
    status: 'draft',
    startAt: null,
    endAt: null,
    createdBy: new Types.ObjectId(),
    createdByName: 'T',
    progress: { invited: 0, completed: 0, percent: 0, health: 'no_schedule' },
    topics: [],
    assignedUserIds: [],
    participantIds: [],
    save: jest.fn().mockResolvedValue(undefined),
    toObject() {
      const { save: _s, toObject: _t, ...rest } = session;
      void _s;
      void _t;
      return rest;
    },
  };
  const campaign = {
    _id: new Types.ObjectId(),
    orgId: ORG,
    title: 'T',
    type: 'independent',
    status: 'draft',
    sessionsTotal: 1,
    createdBy: new Types.ObjectId(),
  };
  const lean = (v: unknown) => ({ lean: jest.fn().mockResolvedValue(v) });
  const campaigns = {
    updateOne: jest.fn().mockResolvedValue({}),
    findOne: jest.fn().mockReturnValue(lean(campaign)),
  };
  const sessionModel = {
    updateMany: jest.fn().mockResolvedValue({}),
    find: jest.fn().mockImplementation(() => ({
      lean: () => Promise.resolve([session]),
      sort: () => Object.assign(Promise.resolve([session]), { lean: () => Promise.resolve([session]) }),
    })),
    findById: jest.fn().mockResolvedValue(session),
  };
  const campaignsService = new CampaignsService(
    campaigns as unknown as Model<CampaignDocument>,
    sessionModel as unknown as Model<SessionDocument>,
    {} as unknown as Model<SessionTemplateDocument>,
    {} as unknown as AiService,
  );
  const sessionsService = new SessionsService(
    sessionModel as unknown as Model<SessionDocument>,
    { get: jest.fn() } as unknown as ConfigService,
    {} as unknown as ContactsService,
    {} as unknown as TemplatesService,
    {} as unknown as Model<KnowledgeCollectionDocument>,
  );
  await campaignsService.launch(String(ORG), String(campaign._id), window);
  return { session, sessionsService };
}

describe('employee join eligibility for campaign sessions (scenario H)', () => {
  it('future launch: session is scheduled — joinable but NOT accepting responses, and not treated as ongoing', async () => {
    const { session, sessionsService } = await launchOne({ startAt: iso(NOW + DAY), endAt: iso(NOW + 20 * DAY) });
    expect(session.status).toBe('scheduled');

    const info = await sessionsService.getJoinInfo(String(session._id));
    expect(info.status).toBe('scheduled');
    expect(info.acceptingResponses).toBe(false);
    expect(session.save).toHaveBeenCalledTimes(1); // only the launch save; join did not activate it
  });

  it('F+H: once the start time passes, joining soft-activates it to ongoing and it accepts responses', async () => {
    const { session, sessionsService } = await launchOne({ startAt: iso(NOW + DAY), endAt: iso(NOW + 20 * DAY) });

    clock = NOW + DAY; // start arrives; no relaunch, no worker
    const info = await sessionsService.getJoinInfo(String(session._id));

    expect(info.status).toBe('ongoing');
    expect(info.acceptingResponses).toBe(true);
    expect(session.status).toBe('ongoing');
  });

  it('C: launched with start == now is immediately ongoing and accepting', async () => {
    const { session, sessionsService } = await launchOne({ startAt: iso(NOW), endAt: iso(NOW + 20 * DAY) });
    expect(session.status).toBe('ongoing');
    const info = await sessionsService.getJoinInfo(String(session._id));
    expect(info).toMatchObject({ status: 'ongoing', acceptingResponses: true });
  });

  it('D: launched with a past start (still within its window) is ongoing and accepting', async () => {
    const { session, sessionsService } = await launchOne({ startAt: iso(NOW - DAY), endAt: iso(NOW + 20 * DAY) });
    const info = await sessionsService.getJoinInfo(String(session._id));
    expect(info).toMatchObject({ status: 'ongoing', acceptingResponses: true });
  });

  it('E: after the session window ends, joining is refused (existing "has ended" rule)', async () => {
    const { session, sessionsService } = await launchOne({ startAt: iso(NOW - HOUR), endAt: iso(NOW + 20 * DAY) });
    clock = (session.endAt as Date).getTime() + 1;
    await expect(sessionsService.getJoinInfo(String(session._id))).rejects.toThrow('Session has ended');
    expect(sessionsService.acceptingResponses({
      status: 'ongoing',
      startAt: iso(NOW - HOUR),
      endAt: (session.endAt as Date).toISOString(),
    })).toBe(false);
  });

  it('completed sessions are not open for joining', async () => {
    const { session, sessionsService } = await launchOne({ startAt: iso(NOW - HOUR), endAt: iso(NOW + 20 * DAY) });
    session.status = 'completed';
    await expect(sessionsService.getJoinInfo(String(session._id))).rejects.toThrow('not open for joining');
  });
});
