import { ForbiddenException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { Model, Types } from 'mongoose';
import { sessionProgress } from '../campaigns/campaign-progress';
import { ContactsService } from '../contacts/contacts.service';
import { ResponsesService } from '../responses/responses.service';
import type {
  ContactDocument,
  ContactGroupDocument,
} from '../schemas/contact.schema';
import type { ResponseDocument } from '../schemas/response.schema';
import type { SessionDocument } from '../schemas/session.schema';
import type { UserDocument } from '../schemas/user.schema';
import type { TemplatesService } from '../templates/templates.service';
import { SessionsService } from './sessions.service';

/**
 * Wizard S4 → launch → My Assignments → submit → board progress, end to end, on in-memory
 * models that filter like MongoDB. Contact ids and User ids are always different here, so
 * any place that mixes them up fails.
 */

type Doc = Record<string, unknown>;
type Filter = Record<string, unknown>;

const same = (a: unknown, b: unknown) => String(a) === String(b);

/** The subset of MongoDB matching these services use: equality, array membership, $in, $lte, $or. */
function matches(doc: Doc, filter: Filter): boolean {
  return Object.entries(filter).every(([key, cond]) => {
    if (key === '$or') return (cond as Filter[]).some((f) => matches(doc, f));
    const value = doc[key];
    const has = (x: unknown) =>
      Array.isArray(value) ? value.some((v) => same(v, x)) : same(value, x);
    if (cond && typeof cond === 'object' && !(cond instanceof Types.ObjectId)) {
      const c = cond as { $in?: unknown[]; $lte?: Date };
      if (c.$in) return c.$in.some(has);
      if (c.$lte) return value instanceof Date && value <= c.$lte;
      return false;
    }
    return has(cond);
  });
}

function applySet(doc: Doc, set: Doc) {
  for (const [path, value] of Object.entries(set)) {
    const keys = path.split('.');
    let target = doc;
    for (const k of keys.slice(0, -1)) target = target[k] as Doc;
    target[keys[keys.length - 1]] = value;
  }
}

const copy = (d: Doc): Doc => ({ ...d, progress: { ...(d.progress as Doc) } });

/** A query that supports the chained calls the services make, then resolves to rows. */
function query<T>(run: () => T) {
  const q = {
    select: () => q,
    sort: () => q,
    skip: () => q,
    limit: () => q,
    lean: () => Promise.resolve(run()),
  };
  return q;
}

const ORG_A = new Types.ObjectId();
const ORG_B = new Types.ObjectId();
const id = () => new Types.ObjectId();

const users = {
  asha: { _id: id(), orgId: ORG_A, email: 'asha@a.io' },
  ravi: { _id: id(), orgId: ORG_A, email: 'ravi.login@a.io' },
  notSelected: { _id: id(), orgId: ORG_A, email: 'other@a.io' },
  meeraInB: { _id: id(), orgId: ORG_B, email: 'meera@a.io' },
};

const contact = (
  orgId: Types.ObjectId,
  email: string,
  userId: Types.ObjectId | null = null,
) => ({
  _id: id(),
  orgId,
  name: email.split('@')[0],
  email,
  groupIds: [],
  contactType: 'employee',
  userId,
});

const contacts = {
  /** Same email as an org-A user, no stored link. */
  asha: contact(ORG_A, 'asha@a.io'),
  /** Stored link to an org-A user whose login email differs. */
  ravi: contact(ORG_A, 'ravi@a.io', users.ravi._id),
  /** A second contact linked to Asha's account; she must be assigned once. */
  ashaAlias: contact(ORG_A, 'asha.personal@x.io', users.asha._id),
  /** No user account anywhere. */
  noAccount: contact(ORG_A, 'nobody@a.io'),
  /** The only user with this email is in org B. */
  meera: contact(ORG_A, 'meera@a.io'),
  /** Stored link pointing at a user in another org. */
  spoofed: contact(ORG_A, 'spoof@a.io', users.meeraInB._id),
  /** A contact in org B, selected by id from org A. */
  inOrgB: contact(ORG_B, 'asha@a.io', users.meeraInB._id),
};

function setup() {
  const contactRows: Doc[] = Object.values(contacts).map((c) => ({ ...c }));
  const userRows: Doc[] = Object.values(users).map((u) => ({ ...u }));
  const sessionRows: Doc[] = [];
  const responseRows: Doc[] = [];

  const contactModel = {
    find: (f: Filter) => query(() => contactRows.filter((d) => matches(d, f))),
    countDocuments: (f: Filter) =>
      Promise.resolve(contactRows.filter((d) => matches(d, f)).length),
  };
  const userModel = {
    find: (f: Filter) => query(() => userRows.filter((d) => matches(d, f))),
  };
  const sessionModel = {
    findOne: (f: Filter) =>
      query(() => {
        const doc = sessionRows.find((d) => matches(d, f));
        return doc ? copy(doc) : null;
      }),
    findOneAndUpdate: (f: Filter, update: { $set: Doc }) =>
      query(() => {
        const doc = sessionRows.find((d) => matches(d, f));
        if (!doc) return null;
        applySet(doc, update.$set);
        return copy(doc);
      }),
    updateOne: (f: Filter, update: { $set: Doc }) => {
      const doc = sessionRows.find((d) => matches(d, f));
      if (doc) applySet(doc, update.$set);
      return Promise.resolve({});
    },
    updateMany: (f: Filter, update: { $set: Doc }) => {
      sessionRows
        .filter((d) => matches(d, f))
        .forEach((d) => applySet(d, update.$set));
      return Promise.resolve({});
    },
    find: (f: Filter) =>
      query(() => sessionRows.filter((d) => matches(d, f)).map(copy)),
    findById: (sessionId: string) => {
      const doc = sessionRows.find((d) => same(d._id, sessionId));
      if (!doc) return Promise.resolve(null);
      return Promise.resolve(
        Object.assign(doc, {
          save: () => Promise.resolve(doc),
          toObject: () => copy(doc),
        }),
      );
    },
  };
  const responseModel = {
    find: (f: Filter) => query(() => responseRows.filter((d) => matches(d, f))),
    findOne: (f: Filter) =>
      Promise.resolve(responseRows.find((d) => matches(d, f)) ?? null),
    create: (d: Doc) => {
      const saved = { _id: id(), ...d };
      responseRows.push(saved);
      return Promise.resolve({ toObject: () => saved });
    },
  };

  const contactsService = new ContactsService(
    contactModel as unknown as Model<ContactDocument>,
    {} as Model<ContactGroupDocument>,
    userModel as unknown as Model<UserDocument>,
  );
  const config = {
    get: (_key: string, fallback: string) => fallback,
  } as unknown as ConfigService;
  const sessionsService = new SessionsService(
    sessionModel as unknown as Model<SessionDocument>,
    config,
    contactsService,
    {} as TemplatesService,
    {} as never,
  );
  const responsesService = new ResponsesService(
    responseModel as unknown as Model<ResponseDocument>,
    sessionModel as unknown as Model<SessionDocument>,
    sessionsService,
  );

  /** A one-topic survey draft in org A, as the wizard has it before S4. */
  function draft(): string {
    const sessionId = id();
    sessionRows.push({
      _id: sessionId,
      orgId: ORG_A,
      title: 'Pulse',
      type: 'survey',
      status: 'draft',
      startAt: null,
      endAt: null,
      createdBy: users.notSelected._id,
      createdByName: 'Admin',
      campaignId: null,
      progress: { invited: 0, completed: 0, percent: 0, health: 'no_schedule' },
      topics: [{ id: 't1', title: 'How is it going?', order: 1 }],
      participantIds: [],
      assignedUserIds: [],
      invitation: { subject: '', header: '', body: '' },
    });
    return String(sessionId);
  }

  /** S4 Continue (saves the selected contact ids), then launch starting a minute ago. */
  async function selectAndLaunch(selected: Array<{ _id: Types.ObjectId }>) {
    const sessionId = draft();
    await sessionsService.updateDraft(String(ORG_A), sessionId, {
      participantIds: selected.map((c) => String(c._id)),
      wizardStep: 'reports',
    });
    const launched = await sessionsService.launch(String(ORG_A), sessionId, {
      startAt: new Date(Date.now() - 60_000).toISOString(),
      endAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
    });
    return { sessionId, launched: launched.session };
  }

  const submit = (
    sessionId: string,
    user: { _id: Types.ObjectId; orgId: Types.ObjectId },
  ) =>
    responsesService.submit(
      sessionId,
      { userId: String(user._id), orgId: String(user.orgId) },
      { answers: [{ topicId: 't1', text: 'Good' }] },
    );

  return {
    contactsService,
    sessionsService,
    responsesService,
    selectAndLaunch,
    submit,
  };
}

const str = (x: { _id: Types.ObjectId }) => String(x._id);

describe('Wizard S4 participants → employee assignments', () => {
  it('S4 contact lookups report each contact’s same-org user account, or none', async () => {
    const { contactsService } = setup();
    const all = Object.values(contacts).map(str);
    const { items } = await contactsService.listContacts(String(ORG_A), {
      ids: all,
    });
    const userIdOf = new Map(items.map((c) => [c.id, c.userId]));

    expect(userIdOf.get(str(contacts.asha))).toBe(str(users.asha));
    expect(userIdOf.get(str(contacts.ravi))).toBe(str(users.ravi));
    expect(userIdOf.get(str(contacts.ashaAlias))).toBe(str(users.asha));
    expect(userIdOf.get(str(contacts.noAccount))).toBeNull();
    expect(userIdOf.get(str(contacts.meera))).toBeNull();
    expect(userIdOf.get(str(contacts.spoofed))).toBeNull();
    expect(userIdOf.has(str(contacts.inOrgB))).toBe(false);
  });

  it('the paged directory reports linked accounts too', async () => {
    const { contactsService } = setup();
    const { items } = await contactsService.listContacts(String(ORG_A), {});
    expect(items.every((c) => c.orgId === String(ORG_A))).toBe(true);
    expect(items.find((c) => c.id === str(contacts.asha))?.userId).toBe(
      str(users.asha),
    );
    expect(
      items.find((c) => c.id === str(contacts.noAccount))?.userId,
    ).toBeNull();
  });

  it('launch keeps contact ids as participants and assigns only same-org user ids, once each', async () => {
    const { selectAndLaunch } = setup();
    const { launched } = await selectAndLaunch(Object.values(contacts));

    expect(launched.participantIds).toEqual(Object.values(contacts).map(str));
    expect(launched.assignedUserIds).toEqual([
      str(users.asha),
      str(users.ravi),
    ]);
    expect(launched.assignedUserIds).not.toContain(str(users.meeraInB));
    for (const c of Object.values(contacts)) {
      expect(launched.assignedUserIds).not.toContain(str(c));
    }
    expect(launched.progress.invited).toBe(2);
    expect(launched.participantCount).toBe(2);
  });

  it('My Assignments lists the session for mapped employees only', async () => {
    const { selectAndLaunch, responsesService } = setup();
    const { sessionId } = await selectAndLaunch(Object.values(contacts));
    const mine = (u: { _id: Types.ObjectId; orgId: Types.ObjectId }) =>
      responsesService.listAssignments(String(u._id), String(u.orgId));

    expect((await mine(users.asha)).map((a) => a.id)).toEqual([sessionId]);
    expect((await mine(users.ravi)).map((a) => a.id)).toEqual([sessionId]);
    expect(await mine(users.notSelected)).toEqual([]);
    expect(await mine(users.meeraInB)).toEqual([]);
    // A contact id is not a user id, so it never finds the session.
    expect(
      await responsesService.listAssignments(str(contacts.asha), String(ORG_A)),
    ).toEqual([]);
  });

  it('a launch where no selected contact has an account assigns nobody', async () => {
    const { selectAndLaunch, responsesService } = setup();
    const { launched } = await selectAndLaunch([
      contacts.noAccount,
      contacts.meera,
    ]);

    expect(launched.assignedUserIds).toEqual([]);
    expect(launched.progress.invited).toBe(0);
    expect(
      await responsesService.listAssignments(
        str(users.meeraInB),
        String(ORG_B),
      ),
    ).toEqual([]);
  });

  it('board progress counts completions against the assigned employees', async () => {
    const { selectAndLaunch, submit, sessionsService, responsesService } =
      setup();
    const { sessionId } = await selectAndLaunch(Object.values(contacts));

    await submit(sessionId, users.asha);
    let board = await sessionsService.getOne(String(ORG_A), sessionId);
    expect(board.progress).toMatchObject({
      invited: 2,
      completed: 1,
      percent: 50,
    });
    expect(
      sessionProgress({ _id: sessionId, progress: board.progress }).percentage,
    ).toBe(50);

    await expect(submit(sessionId, users.notSelected)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    await expect(submit(sessionId, users.meeraInB)).rejects.toBeInstanceOf(
      ForbiddenException,
    );

    await submit(sessionId, users.ravi);
    board = await sessionsService.getOne(String(ORG_A), sessionId);
    expect(board.progress).toMatchObject({
      invited: 2,
      completed: 2,
      percent: 100,
    });
    expect(board.status).toBe('completed');
    expect(
      sessionProgress({ _id: sessionId, progress: board.progress }),
    ).toMatchObject({
      percentage: 100,
      hasDataIssue: false,
    });
    // Completed sessions leave My Assignments (it lists open sessions only).
    expect(
      await responsesService.listAssignments(str(users.asha), String(ORG_A)),
    ).toEqual([]);
  });
});
