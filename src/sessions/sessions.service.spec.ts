import { ConfigService } from '@nestjs/config';
import { Model, Types } from 'mongoose';
import { SessionDocument } from '../schemas/session.schema';
import { ContactsService } from '../contacts/contacts.service';
import type { TemplatesService } from '../templates/templates.service';
import { SessionsService } from './sessions.service';

/**
 * Focused on knowledgeCollectionIds (new field for the Describe Session
 * Knowledge Base scoping feature) — this module otherwise has no existing
 * test file, so this intentionally does not attempt broader coverage.
 */

function leanChain<T>(value: T) {
  return { lean: jest.fn().mockResolvedValue(value) };
}

type SessionModelMock = {
  create: jest.Mock;
  findOneAndUpdate: jest.Mock;
  findOne: jest.Mock;
};

type CollectionRecord = { _id: Types.ObjectId; orgId: string; status: string };

function makeService(
  opts: { sessionOverrides?: Partial<SessionModelMock>; collections?: CollectionRecord[] } = {},
) {
  const sessions: SessionModelMock = {
    create: jest.fn(),
    findOneAndUpdate: jest.fn(),
    findOne: jest.fn(),
    ...opts.sessionOverrides,
  };
  // KnowledgeCollection model that applies the org + id filters updateDraft builds.
  const kbCollections = {
    find: jest.fn(
      (f: { _id: { $in: Types.ObjectId[] }; orgId: Types.ObjectId }) => ({
        select: () => ({
          lean: async () =>
            (opts.collections ?? []).filter(
              (c) =>
                f._id.$in.some((id) => id.toString() === c._id.toString()) &&
                c.orgId === f.orgId.toString(),
            ),
        }),
      }),
    ),
  };
  const config = { get: jest.fn() } as unknown as ConfigService;
  const contactsService = {} as unknown as ContactsService;
  const service = new SessionsService(
    sessions as unknown as Model<SessionDocument>,
    config,
    contactsService,
    {} as TemplatesService,
    kbCollections as never,
  );
  return { service, sessions, kbCollections };
}

function makeSessionDoc(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    _id: new Types.ObjectId(),
    orgId: new Types.ObjectId(),
    title: 'Draft session',
    type: 'one_on_one',
    status: 'draft',
    startAt: null,
    endAt: null,
    createdBy: new Types.ObjectId(),
    createdByName: 'Tester',
    campaignId: null,
    progress: { invited: 0, completed: 0, percent: 0, health: 'no_schedule' },
    favorite: false,
    topics: [],
    goalPrompt: null,
    wizardStep: 'describe',
    entryMode: 'blank',
    tone: null,
    reportTemplateId: null,
    participantIds: [],
    assignedUserIds: [],
    participantTitle: null,
    participantDescription: null,
    welcomeMessage: null,
    anonymous: false,
    invitation: { subject: '', header: '', body: '' },
    engagementMetrics: [],
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

const ORG_ID = new Types.ObjectId().toString();

describe('SessionsService.softActivateIfDue', () => {
  const HOUR = 60 * 60 * 1000;

  /** A mutable stand-in for a Mongoose document: toObject() reflects the current field values. */
  function makeDoc(fields: { status: string; startAt: unknown }) {
    const doc: Record<string, unknown> & { save: jest.Mock; toObject: () => unknown } = {
      ...makeSessionDoc({ ...fields }),
      save: jest.fn().mockResolvedValue(undefined),
      toObject() {
        const { save: _save, toObject: _toObject, ...rest } = doc;
        void _save;
        void _toObject;
        return rest;
      },
    };
    return doc;
  }

  async function activate(fields: { status: string; startAt: unknown }) {
    const doc = makeDoc(fields);
    const { service, sessions } = makeService({
      sessionOverrides: { findById: jest.fn().mockResolvedValue(doc) } as never,
    });
    void sessions;
    const result = await service.softActivateIfDue(String(doc._id));
    return { result, doc };
  }

  it('flips scheduled → ongoing when startAt (Date) has passed', async () => {
    const { result, doc } = await activate({
      status: 'scheduled',
      startAt: new Date(Date.now() - HOUR),
    });
    expect(result?.status).toBe('ongoing');
    expect(doc.save).toHaveBeenCalledTimes(1);
  });

  it('flips scheduled → ongoing when startAt is a past ISO string', async () => {
    const { result, doc } = await activate({
      status: 'scheduled',
      startAt: new Date(Date.now() - HOUR).toISOString(),
    });
    expect(result?.status).toBe('ongoing');
    expect(doc.save).toHaveBeenCalledTimes(1);
  });

  it('keeps scheduled when startAt is in the future', async () => {
    const { result, doc } = await activate({
      status: 'scheduled',
      startAt: new Date(Date.now() + HOUR),
    });
    expect(result?.status).toBe('scheduled');
    expect(doc.save).not.toHaveBeenCalled();
  });

  it.each([null, 'not-a-date'])('does not activate when startAt is %p', async (startAt) => {
    const { result, doc } = await activate({ status: 'scheduled', startAt });
    expect(result?.status).toBe('scheduled');
    expect(doc.save).not.toHaveBeenCalled();
  });

  it.each(['draft', 'completed', 'ongoing', 'archived'])(
    'leaves a %s session untouched even with a past startAt',
    async (status) => {
      const { result, doc } = await activate({ status, startAt: new Date(Date.now() - HOUR) });
      expect(result?.status).toBe(status);
      expect(doc.save).not.toHaveBeenCalled();
    },
  );

  it('returns null for an unknown session', async () => {
    const { service } = makeService({
      sessionOverrides: { findById: jest.fn().mockResolvedValue(null) } as never,
    });
    await expect(service.softActivateIfDue('x')).resolves.toBeNull();
  });
});

describe('SessionsService.createDraft', () => {
  it('defaults knowledgeCollectionIds to an empty array for a brand-new draft', async () => {
    const { service, sessions } = makeService();
    sessions.create.mockResolvedValue({ toObject: () => makeSessionDoc() });

    await service.createDraft(
      { userId: new Types.ObjectId().toString(), orgId: ORG_ID, name: 'Tester' },
      {},
    );

    expect(sessions.create.mock.calls[0][0].knowledgeCollectionIds).toEqual([]);
  });
});

describe('SessionsService.updateDraft — knowledgeCollectionIds', () => {
  it('persists a provided knowledgeCollectionIds selection via $set', async () => {
    const collectionId = new Types.ObjectId();
    const { service, sessions } = makeService({
      collections: [{ _id: collectionId, orgId: ORG_ID, status: 'active' }],
    });
    sessions.findOneAndUpdate.mockReturnValue(
      leanChain(makeSessionDoc({ knowledgeCollectionIds: [collectionId.toString()] })),
    );

    await service.updateDraft(ORG_ID, 'session-id', {
      knowledgeCollectionIds: [collectionId.toString()],
    });

    const [, update] = sessions.findOneAndUpdate.mock.calls[0];
    expect((update as { $set: Record<string, unknown> }).$set.knowledgeCollectionIds).toEqual([
      collectionId.toString(),
    ]);
  });

  it("drops another org's, unknown and malformed collection ids but keeps archived ones of this org", async () => {
    const mine = new Types.ObjectId();
    const foreign = new Types.ObjectId();
    const archived = new Types.ObjectId();
    const { service, sessions } = makeService({
      collections: [
        { _id: mine, orgId: ORG_ID, status: 'active' },
        { _id: foreign, orgId: new Types.ObjectId().toString(), status: 'active' },
        { _id: archived, orgId: ORG_ID, status: 'archived' },
      ],
    });
    sessions.findOneAndUpdate.mockReturnValue(leanChain(makeSessionDoc()));

    await service.updateDraft(ORG_ID, 'session-id', {
      knowledgeCollectionIds: [
        foreign.toString(),
        mine.toString(),
        archived.toString(), // archived collections keep their sources, so the scope is valid
        new Types.ObjectId().toString(),
        'not-an-id',
        mine.toString(), // duplicate
      ],
    });

    const [, update] = sessions.findOneAndUpdate.mock.calls[0];
    expect((update as { $set: Record<string, unknown> }).$set.knowledgeCollectionIds).toEqual([
      mine.toString(),
      archived.toString(),
    ]);
  });

  it('persists an empty selection when every submitted id is foreign (never widens to someone else)', async () => {
    const foreign = new Types.ObjectId();
    const { service, sessions } = makeService({
      collections: [{ _id: foreign, orgId: new Types.ObjectId().toString(), status: 'active' }],
    });
    sessions.findOneAndUpdate.mockReturnValue(leanChain(makeSessionDoc()));

    await service.updateDraft(ORG_ID, 'session-id', {
      knowledgeCollectionIds: [foreign.toString()],
    });

    const [, update] = sessions.findOneAndUpdate.mock.calls[0];
    expect((update as { $set: Record<string, unknown> }).$set.knowledgeCollectionIds).toEqual([]);
  });

  it('never touches knowledgeCollectionIds when the field is omitted from the PATCH — does not clobber an existing selection with other, unrelated field updates', async () => {
    const { service, sessions } = makeService();
    sessions.findOneAndUpdate.mockReturnValue(leanChain(makeSessionDoc()));

    await service.updateDraft(ORG_ID, 'session-id', { title: 'New title' });

    const [, update] = sessions.findOneAndUpdate.mock.calls[0];
    expect(
      Object.prototype.hasOwnProperty.call(
        (update as { $set: Record<string, unknown> }).$set,
        'knowledgeCollectionIds',
      ),
    ).toBe(false);
  });

  it('can clear a selection back to an empty array', async () => {
    const { service, sessions } = makeService();
    sessions.findOneAndUpdate.mockReturnValue(leanChain(makeSessionDoc({ knowledgeCollectionIds: [] })));

    await service.updateDraft(ORG_ID, 'session-id', { knowledgeCollectionIds: [] });

    const [, update] = sessions.findOneAndUpdate.mock.calls[0];
    expect((update as { $set: Record<string, unknown> }).$set.knowledgeCollectionIds).toEqual([]);
  });

  it('scopes the update to this exact org, not by session id alone', async () => {
    const { service, sessions } = makeService();
    sessions.findOneAndUpdate.mockReturnValue(leanChain(makeSessionDoc()));

    await service.updateDraft(ORG_ID, 'session-id', { knowledgeCollectionIds: [] });

    const [filter] = sessions.findOneAndUpdate.mock.calls[0];
    expect((filter as { orgId: Types.ObjectId }).orgId.toString()).toBe(ORG_ID);
  });
});

describe('SessionsService — toDto knowledgeCollectionIds (old-draft compatibility)', () => {
  it('returns an empty array when the underlying document predates this field entirely', async () => {
    const { service, sessions } = makeService();
    const legacyDoc = makeSessionDoc();
    delete legacyDoc.knowledgeCollectionIds; // simulates a draft created before this field existed
    sessions.findOne.mockReturnValue(leanChain(legacyDoc));

    const result = await service.getOne(ORG_ID, 'session-id');

    expect(result.knowledgeCollectionIds).toEqual([]);
  });

  it('round-trips a populated selection unchanged', async () => {
    const { service, sessions } = makeService();
    const ids = [new Types.ObjectId().toString(), new Types.ObjectId().toString()];
    sessions.findOne.mockReturnValue(leanChain(makeSessionDoc({ knowledgeCollectionIds: ids })));

    const result = await service.getOne(ORG_ID, 'session-id');

    expect(result.knowledgeCollectionIds).toEqual(ids);
  });
});
