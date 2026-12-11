import {
  BadRequestException,
  NotFoundException,
  ValidationPipe,
} from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { Model, Types } from 'mongoose';
import type { ContactsService } from '../contacts/contacts.service';
import type { ReportTemplateDocument } from '../schemas/report-template.schema';
import type { SessionDocument } from '../schemas/session.schema';
import type { SessionTemplateDocument } from '../schemas/session-template.schema';
import { TemplatesService } from '../templates/templates.service';
import { SessionsController } from './sessions.controller';
import { SessionsService } from './sessions.service';

/**
 * Templates in Create Session S2: listing templates for a session type and applying one
 * to a draft, on in-memory models that filter like MongoDB (incl. the template access
 * filter), so organisation isolation is exercised for real.
 */

type Doc = Record<string, unknown>;
type Filter = Record<string, unknown>;

/** Ids and strings compare by value; a null condition also matches a missing field. */
const key = (v: unknown) =>
  v instanceof Types.ObjectId
    ? v.toHexString()
    : typeof v === 'string'
      ? v
      : JSON.stringify(v);
const same = (a: unknown, b: unknown) =>
  b === null ? a === null || a === undefined : key(a) === key(b);

function matches(doc: Doc, filter: Filter): boolean {
  return Object.entries(filter).every(([key, cond]) => {
    if (key === '$and') return (cond as Filter[]).every((f) => matches(doc, f));
    if (key === '$or') return (cond as Filter[]).some((f) => matches(doc, f));
    const value = doc[key];
    if (cond && typeof cond === 'object' && !(cond instanceof Types.ObjectId)) {
      const c = cond as { $ne?: unknown; $exists?: boolean };
      if ('$ne' in c) return !same(value, c.$ne);
      if ('$exists' in c) return (value !== undefined) === c.$exists;
      return false;
    }
    return Array.isArray(value)
      ? value.some((v) => same(v, cond))
      : same(value, cond);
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

const query = <T>(run: () => T) => {
  const q = { sort: () => q, lean: () => Promise.resolve(run()) };
  return q;
};

const ORG_A = new Types.ObjectId();
const ORG_B = new Types.ObjectId();
const HR = new Types.ObjectId();
const OTHER_HR = new Types.ObjectId();

function template(o: Doc): Doc {
  return {
    _id: new Types.ObjectId(),
    orgId: null,
    description: '',
    goalPrompt: null,
    tone: null,
    topics: [],
    category: 'Other',
    tags: [],
    audience: '',
    estimatedDurationMinutes: 15,
    visibility: 'organization',
    createdBy: null,
    version: 1,
    status: 'published',
    createdAt: new Date(),
    ...o,
  };
}

const templates = {
  systemOneOnOne: template({
    name: 'New hire check-in',
    sessionType: 'one_on_one',
    description: 'First-month check-in',
    goalPrompt: 'Understand how new hires are settling in',
    tone: 'warm',
    topics: [
      { id: 't1', title: 'First-week experience', order: 1 },
      { id: 't2', title: 'Belonging & support', order: 2 },
    ],
  }),
  orgSurvey: template({
    name: 'Team pulse',
    sessionType: 'survey',
    orgId: ORG_A,
    description: 'Quick team pulse',
    tone: 'neutral',
    topics: [
      {
        id: 'q1',
        title: 'How was your week?',
        order: 1,
        responseType: 'scale',
        options: ['Bad', 'Great'],
      },
      { id: 'q2', title: 'Best part?', order: 2, responseType: 'text' },
      {
        id: 'q3',
        title: 'Pick one',
        order: 3,
        responseType: 'multiple_choice',
        options: ['A', 'B', 'C'],
      },
      { id: 'q4', title: 'Recommend us?', order: 4, responseType: 'yes_no' },
      { id: 'q5', title: 'Workload', order: 5, responseType: 'scale' },
      { id: 'q6', title: 'Tools', order: 6, responseType: 'text' },
      { id: 'q7', title: 'Anything else?', order: 7, responseType: 'text' },
    ],
  }),
  orgBSurvey: template({
    name: 'Org B survey',
    sessionType: 'survey',
    orgId: ORG_B,
    topics: [{ id: 'x', title: 'Org B only', order: 1 }],
  }),
  myPrivate: template({
    name: 'My private 1:1',
    sessionType: 'one_on_one',
    orgId: ORG_A,
    visibility: 'private',
    createdBy: HR,
    description: 'Description used as the goal',
    topics: [{ id: 'p1', title: 'Private topic', order: 1 }],
  }),
  colleaguesPrivate: template({
    name: "Colleague's private",
    sessionType: 'one_on_one',
    orgId: ORG_A,
    visibility: 'private',
    createdBy: OTHER_HR,
  }),
  archived: template({
    name: 'Old 1:1',
    sessionType: 'one_on_one',
    status: 'archived',
  }),
  draft: template({
    name: 'Draft survey',
    sessionType: 'survey',
    orgId: ORG_A,
    status: 'draft',
  }),
};

function setup() {
  const templateRows = Object.values(templates).map((t) => ({ ...t }));
  const sessionRows: Doc[] = [];

  const templateModel = {
    find: (f: Filter) =>
      query(() =>
        templateRows
          .filter((d) => matches(d, f))
          .sort((a, b) => String(a.name).localeCompare(String(b.name))),
      ),
    findOne: (f: Filter) =>
      query(() => templateRows.find((d) => matches(d, f)) ?? null),
  };
  const sessionModel = {
    findOne: (f: Filter) =>
      query(() => {
        const d = sessionRows.find((s) => matches(s, f));
        return d ? { ...d } : null;
      }),
    findOneAndUpdate: (f: Filter, update: { $set: Doc }) =>
      query(() => {
        const d = sessionRows.find((s) => matches(s, f));
        if (!d) return null;
        applySet(d, update.$set);
        return { ...d };
      }),
    updateOne: (f: Filter, update: { $set: Doc }) => {
      const d = sessionRows.find((s) => matches(s, f));
      if (d) applySet(d, update.$set);
      return Promise.resolve({});
    },
  };

  const templatesService = new TemplatesService(
    {} as Model<ReportTemplateDocument>,
    templateModel as unknown as Model<SessionTemplateDocument>,
  );
  const sessions = new SessionsService(
    sessionModel as unknown as Model<SessionDocument>,
    {} as ConfigService,
    {} as ContactsService,
    templatesService,
    {} as never,
  );

  function draft(o: Doc = {}): string {
    const _id = new Types.ObjectId();
    sessionRows.push({
      _id,
      orgId: ORG_A,
      title: 'Untitled session',
      type: 'one_on_one',
      status: 'draft',
      tone: 'supportive',
      goalPrompt: null,
      topics: [],
      participantIds: [],
      sessionTemplateId: null,
      progress: { invited: 0, completed: 0, percent: 0, health: 'no_schedule' },
      createdBy: HR,
      createdByName: 'HR',
      ...o,
    });
    return String(_id);
  }

  const raw = (id: string) => sessionRows.find((s) => same(s._id, id))!;
  return { templatesService, sessions, draft, raw };
}

const hr = { orgId: String(ORG_A), userId: String(HR) };
const idOf = (t: Doc) => String(t._id);

describe('templates offered in S2', () => {
  it('lists only published templates of the session type that the user can see', async () => {
    const { templatesService } = setup();
    const names = async (sessionType: 'one_on_one' | 'survey') =>
      (
        await templatesService.listSessionTemplates(hr, { sessionType })
      ).items.map((t) => t.name);

    expect(await names('one_on_one')).toEqual([
      'My private 1:1',
      'New hire check-in',
    ]);
    expect(await names('survey')).toEqual(['Team pulse']);
  });

  it("never lists another organisation's templates", async () => {
    const { templatesService } = setup();
    const all = await templatesService.listSessionTemplates(hr, {
      status: 'all',
    });
    expect(all.items.map((t) => t.name)).not.toContain('Org B survey');
    expect(all.items.map((t) => t.name)).not.toContain("Colleague's private");
  });
});

describe('SessionsService.applyTemplate', () => {
  it('fills a 1:1 draft with the template title, goal, tone and topics', async () => {
    const { sessions, draft } = setup();
    const id = draft();
    const applied = await sessions.applyTemplate(
      hr,
      id,
      idOf(templates.systemOneOnOne),
    );

    expect(applied).toMatchObject({
      title: 'New hire check-in',
      goalPrompt: 'Understand how new hires are settling in',
      tone: 'warm',
      sessionTemplateId: idOf(templates.systemOneOnOne),
    });
    expect(applied.topics).toEqual([
      { id: 't1', title: 'First-week experience', order: 1 },
      { id: 't2', title: 'Belonging & support', order: 2 },
    ]);
    await expect(sessions.getOne(hr.orgId, id)).resolves.toMatchObject({
      title: 'New hire check-in',
      sessionTemplateId: idOf(templates.systemOneOnOne),
    });
  });

  it('copies every survey question with its response type and options', async () => {
    const { sessions, draft } = setup();
    const id = draft({ type: 'survey' });
    const applied = await sessions.applyTemplate(
      hr,
      id,
      idOf(templates.orgSurvey),
    );

    expect(applied.topics).toHaveLength(7);
    expect(applied.topics[0]).toEqual({
      id: 'q1',
      title: 'How was your week?',
      order: 1,
      responseType: 'scale',
      options: ['Bad', 'Great'],
    });
    expect(applied.topics[2]).toMatchObject({
      responseType: 'multiple_choice',
      options: ['A', 'B', 'C'],
    });
    expect(applied.topics[3]).toEqual({
      id: 'q4',
      title: 'Recommend us?',
      order: 4,
      responseType: 'yes_no',
    });
    expect(applied.tone).toBe('neutral');
  });

  it("uses the description as the goal and keeps the draft's tone when the template has none", async () => {
    const { sessions, draft } = setup();
    const id = draft();
    const applied = await sessions.applyTemplate(
      hr,
      id,
      idOf(templates.myPrivate),
    );
    expect(applied).toMatchObject({
      goalPrompt: 'Description used as the goal',
      tone: 'supportive',
    });
  });

  it('rejects a template for the other session type and leaves the draft unchanged', async () => {
    const { sessions, draft, raw } = setup();
    const surveyDraft = draft({ type: 'survey' });
    await expect(
      sessions.applyTemplate(hr, surveyDraft, idOf(templates.systemOneOnOne)),
    ).rejects.toThrow(
      '"New hire check-in" is a 1:1 template and cannot be used for a Survey session',
    );

    const oneOnOneDraft = draft();
    await expect(
      sessions.applyTemplate(hr, oneOnOneDraft, idOf(templates.orgSurvey)),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(raw(oneOnOneDraft)).toMatchObject({
      title: 'Untitled session',
      topics: [],
      sessionTemplateId: null,
    });
  });

  it("treats another organisation's template, or a colleague's private one, as not found", async () => {
    const { sessions, draft } = setup();
    const id = draft({ type: 'survey' });
    await expect(
      sessions.applyTemplate(hr, id, idOf(templates.orgBSurvey)),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      sessions.applyTemplate(hr, draft(), idOf(templates.colleaguesPrivate)),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it("cannot apply a template to another organisation's session", async () => {
    const { sessions, draft } = setup();
    const id = draft({ orgId: ORG_B });
    await expect(
      sessions.applyTemplate(hr, id, idOf(templates.systemOneOnOne)),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('only applies published templates', async () => {
    const { sessions, draft } = setup();
    await expect(
      sessions.applyTemplate(hr, draft(), idOf(templates.archived)),
    ).rejects.toThrow('Only published templates can be used for a session');
    await expect(
      sessions.applyTemplate(
        hr,
        draft({ type: 'survey' }),
        idOf(templates.draft),
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('only applies to drafts', async () => {
    const { sessions, draft } = setup();
    const id = draft({ status: 'ongoing' });
    await expect(
      sessions.applyTemplate(hr, id, idOf(templates.systemOneOnOne)),
    ).rejects.toThrow(
      'Templates can only be applied while the session is a draft',
    );
  });

  it('can replace one template with another of the same type', async () => {
    const { sessions, draft } = setup();
    const id = draft();
    await sessions.applyTemplate(hr, id, idOf(templates.systemOneOnOne));
    const second = await sessions.applyTemplate(
      hr,
      id,
      idOf(templates.myPrivate),
    );
    expect(second.topics.map((t) => t.title)).toEqual(['Private topic']);
    expect(second.sessionTemplateId).toBe(idOf(templates.myPrivate));
  });
});

describe('template link on later edits', () => {
  it('is dropped when the session type changes and kept otherwise', async () => {
    const { sessions, draft } = setup();
    const id = draft();
    await sessions.applyTemplate(hr, id, idOf(templates.systemOneOnOne));

    await sessions.updateDraft(hr.orgId, id, {
      type: 'one_on_one',
      title: 'Renamed',
    });
    expect((await sessions.getOne(hr.orgId, id)).sessionTemplateId).toBe(
      idOf(templates.systemOneOnOne),
    );

    await sessions.updateDraft(hr.orgId, id, { type: 'survey' });
    expect((await sessions.getOne(hr.orgId, id)).sessionTemplateId).toBeNull();
  });

  it('reads as null on sessions created before the field existed', async () => {
    const { sessions, draft, raw } = setup();
    const id = draft();
    delete raw(id).sessionTemplateId;
    expect((await sessions.getOne(hr.orgId, id)).sessionTemplateId).toBeNull();
  });
});

describe('POST /sessions/:id/apply-template', () => {
  it('passes the caller org and user, never a body orgId', async () => {
    const service = {
      applyTemplate: jest.fn().mockResolvedValue({ id: 's1' }),
    };
    const controller = new SessionsController(
      service as unknown as SessionsService,
      {} as never,
    );
    const templateId = idOf(templates.orgSurvey);
    await controller.applyTemplate(
      {
        user: { orgId: hr.orgId, userId: hr.userId, permissions: [] },
      } as never,
      's1',
      { templateId },
    );
    expect(service.applyTemplate).toHaveBeenCalledWith(hr, 's1', templateId);
  });

  it('requires a valid template id and nothing else in the body', async () => {
    const pipe = new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: true,
    });
    const paramTypes = Reflect.getMetadata(
      'design:paramtypes',
      SessionsController.prototype,
      'applyTemplate',
    ) as (new () => object)[];
    const metatype = paramTypes[2];
    const parse = (body: unknown) =>
      pipe.transform(body, { type: 'body', metatype });

    await expect(
      parse({ templateId: idOf(templates.orgSurvey) }),
    ).resolves.toEqual({
      templateId: idOf(templates.orgSurvey),
    });
    for (const body of [
      {},
      { templateId: 'nope' },
      { templateId: idOf(templates.orgSurvey), orgId: String(ORG_B) },
    ]) {
      await expect(parse(body)).rejects.toBeInstanceOf(BadRequestException);
    }
  });
});
