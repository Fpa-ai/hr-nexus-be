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
import { SeedService } from '../seed/seed.service';
import { TemplatesService } from '../templates/templates.service';
import { UpdateDraftDto } from './dto/session-draft.dto';
import { SessionsService } from './sessions.service';

/**
 * Wizard S5: saving, changing, restoring and skipping a session's report template, and
 * rejecting ones that are invalid, another organisation's, or for the other session type.
 */

type Doc = Record<string, unknown>;
type Filter = Record<string, unknown>;

const key = (v: unknown) =>
  v instanceof Types.ObjectId
    ? v.toHexString()
    : typeof v === 'string'
      ? v
      : JSON.stringify(v);
const same = (a: unknown, b: unknown) =>
  b === null ? a === null || a === undefined : key(a) === key(b);

function matches(doc: Doc, filter: Filter): boolean {
  return Object.entries(filter).every(([k, cond]) => {
    if (k === '$or') return (cond as Filter[]).some((f) => matches(doc, f));
    const value = doc[k];
    if (cond && typeof cond === 'object' && !(cond instanceof Types.ObjectId)) {
      const c = cond as { $ne?: unknown };
      if ('$ne' in c) return !same(value, c.$ne);
      return false;
    }
    return same(value, cond);
  });
}

const query = <T>(run: () => T) => {
  const q = { sort: () => q, lean: () => Promise.resolve(run()) };
  return q;
};

const ORG_A = new Types.ObjectId();
const ORG_B = new Types.ObjectId();

const report = (o: Doc): Doc => ({
  _id: new Types.ObjectId(),
  orgId: null,
  description: '',
  sessionTypes: ['one_on_one', 'survey'],
  ...o,
});

const reports = {
  summary: report({ name: 'Executive summary', kind: 'summary' }),
  themes: report({ name: 'Theme deep-dive', kind: 'themes' }),
  scores: report({
    name: 'Scorecard',
    kind: 'scores',
    sessionTypes: ['survey'],
  }),
  custom: report({ name: 'Custom report', kind: 'custom' }),
  orgBCustom: report({ name: 'Org B custom', kind: 'custom', orgId: ORG_B }),
  orgACustom: report({
    name: 'Org A board pack',
    kind: 'custom',
    orgId: ORG_A,
  }),
};
const idOf = (r: Doc) => String(r._id);

function setup() {
  const reportRows = Object.values(reports).map((r) => ({ ...r }));
  const sessionRows: Doc[] = [];

  const reportModel = {
    find: (f: Filter) =>
      query(() =>
        reportRows
          .filter((d) => matches(d, f))
          .sort((a, b) => String(a.name).localeCompare(String(b.name))),
      ),
    findOne: (f: Filter) =>
      query(() => reportRows.find((d) => matches(d, f)) ?? null),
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
        Object.assign(d, update.$set);
        return { ...d };
      }),
    updateOne: (f: Filter, update: { $set: Doc }) => {
      const d = sessionRows.find((s) => matches(s, f));
      if (d) Object.assign(d, update.$set);
      return Promise.resolve({});
    },
  };

  const templates = new TemplatesService(
    reportModel as unknown as Model<ReportTemplateDocument>,
    {} as Model<SessionTemplateDocument>,
  );
  const sessions = new SessionsService(
    sessionModel as unknown as Model<SessionDocument>,
    {} as ConfigService,
    {} as ContactsService,
    templates,
    {} as never,
  );

  function draft(o: Doc = {}): string {
    const _id = new Types.ObjectId();
    sessionRows.push({
      _id,
      orgId: ORG_A,
      title: 'Pulse',
      type: 'survey',
      status: 'draft',
      reportTemplateId: null,
      topics: [],
      ...o,
    });
    return String(_id);
  }
  const raw = (id: string) => sessionRows.find((s) => same(s._id, id))!;
  return { templates, sessions, draft, raw, reportRows };
}

const org = String(ORG_A);

describe('report templates offered in S5', () => {
  it('lists Summary, Themes, Scores and Custom for surveys', async () => {
    const { templates } = setup();
    const { items } = await templates.listReportTemplates(org, 'survey');
    expect(items.map((t) => t.kind).sort()).toEqual([
      'custom',
      'custom',
      'scores',
      'summary',
      'themes',
    ]);
  });

  it('leaves out survey-only Scores for 1:1 sessions', async () => {
    const { templates } = setup();
    const { items } = await templates.listReportTemplates(org, 'one_on_one');
    expect(items.map((t) => t.name)).not.toContain('Scorecard');
    expect(items.map((t) => t.kind)).toContain('summary');
  });

  it("never lists another organisation's report templates", async () => {
    const { templates } = setup();
    const { items } = await templates.listReportTemplates(org, 'survey');
    expect(items.map((t) => t.name)).toContain('Org A board pack');
    expect(items.map((t) => t.name)).not.toContain('Org B custom');
  });
});

describe('saving reportTemplateId on the session', () => {
  it('saves the selected template id and restores it when the draft is reopened', async () => {
    const { sessions, draft, raw } = setup();
    const id = draft();
    const saved = await sessions.updateDraft(org, id, {
      reportTemplateId: idOf(reports.summary),
    });
    expect(saved.reportTemplateId).toBe(idOf(reports.summary));
    expect(raw(id).reportTemplateId).toBe(idOf(reports.summary));
    expect((await sessions.getOne(org, id)).reportTemplateId).toBe(
      idOf(reports.summary),
    );
  });

  it('accepts each option: Summary, Themes, Scores, Custom and the org’s own', async () => {
    const { sessions, draft } = setup();
    const id = draft();
    for (const r of [
      reports.summary,
      reports.themes,
      reports.scores,
      reports.custom,
      reports.orgACustom,
    ]) {
      const saved = await sessions.updateDraft(org, id, {
        reportTemplateId: idOf(r),
      });
      expect(saved.reportTemplateId).toBe(idOf(r));
    }
  });

  it('changes the selection', async () => {
    const { sessions, draft } = setup();
    const id = draft();
    await sessions.updateDraft(org, id, {
      reportTemplateId: idOf(reports.summary),
    });
    await sessions.updateDraft(org, id, {
      reportTemplateId: idOf(reports.themes),
    });
    expect((await sessions.getOne(org, id)).reportTemplateId).toBe(
      idOf(reports.themes),
    );
  });

  it('skipping saves null, including after an earlier selection', async () => {
    const { sessions, draft } = setup();
    const id = draft();
    expect(
      (await sessions.updateDraft(org, id, { reportTemplateId: null }))
        .reportTemplateId,
    ).toBeNull();
    await sessions.updateDraft(org, id, {
      reportTemplateId: idOf(reports.summary),
    });
    await sessions.updateDraft(org, id, {
      reportTemplateId: null,
      wizardStep: 'schedule',
    });
    expect((await sessions.getOne(org, id)).reportTemplateId).toBeNull();
  });

  it('leaves the saved template alone when other fields are saved', async () => {
    const { sessions, draft } = setup();
    const id = draft();
    await sessions.updateDraft(org, id, {
      reportTemplateId: idOf(reports.summary),
    });
    await sessions.updateDraft(org, id, {
      title: 'Renamed',
      wizardStep: 'schedule',
    });
    expect((await sessions.getOne(org, id)).reportTemplateId).toBe(
      idOf(reports.summary),
    );
  });
});

describe('invalid report templates', () => {
  it('rejects an unknown template and keeps the previous selection', async () => {
    const { sessions, draft, raw } = setup();
    const id = draft({ reportTemplateId: idOf(reports.summary) });
    await expect(
      sessions.updateDraft(org, id, {
        reportTemplateId: String(new Types.ObjectId()),
      }),
    ).rejects.toThrow('Report template not found');
    expect(raw(id).reportTemplateId).toBe(idOf(reports.summary));
  });

  it("rejects another organisation's template", async () => {
    const { sessions, draft } = setup();
    await expect(
      sessions.updateDraft(org, draft(), {
        reportTemplateId: idOf(reports.orgBCustom),
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects a template that does not support the session type', async () => {
    const { sessions, draft } = setup();
    await expect(
      sessions.updateDraft(org, draft({ type: 'one_on_one' }), {
        reportTemplateId: idOf(reports.scores),
      }),
    ).rejects.toThrow('"Scorecard" reports are not available for 1:1 sessions');
  });

  it('checks against the new type when the type changes in the same save', async () => {
    const { sessions, draft } = setup();
    await expect(
      sessions.updateDraft(org, draft(), {
        type: 'one_on_one',
        reportTemplateId: idOf(reports.scores),
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it("cannot save onto another organisation's session", async () => {
    const { sessions, draft } = setup();
    await expect(
      sessions.updateDraft(org, draft({ orgId: ORG_B }), {
        reportTemplateId: idOf(reports.summary),
      }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('rejects a non-id value at validation, and accepts null or no value', async () => {
    const pipe = new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: true,
    });
    const parse = (body: unknown) =>
      pipe.transform(body, { type: 'body', metatype: UpdateDraftDto });
    await expect(parse({ reportTemplateId: 'summary' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(parse({ reportTemplateId: 42 })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(parse({ reportTemplateId: null })).resolves.toEqual({
      reportTemplateId: null,
    });
    await expect(
      parse({ reportTemplateId: idOf(reports.summary) }),
    ).resolves.toEqual({ reportTemplateId: idOf(reports.summary) });
  });
});

describe('changing the session type', () => {
  it('drops a saved template the new type cannot use', async () => {
    const { sessions, draft } = setup();
    const id = draft({ reportTemplateId: idOf(reports.scores) });
    const saved = await sessions.updateDraft(org, id, { type: 'one_on_one' });
    expect(saved.reportTemplateId).toBeNull();
  });

  it('keeps a saved template that suits both types', async () => {
    const { sessions, draft } = setup();
    const id = draft({ reportTemplateId: idOf(reports.summary) });
    const saved = await sessions.updateDraft(org, id, { type: 'one_on_one' });
    expect(saved.reportTemplateId).toBe(idOf(reports.summary));
  });
});

describe('SessionsService.getReportTemplate (for report generation)', () => {
  it('returns the saved template', async () => {
    const { sessions, draft } = setup();
    const id = draft({ reportTemplateId: idOf(reports.themes) });
    await expect(sessions.getReportTemplate(org, id)).resolves.toMatchObject({
      id: idOf(reports.themes),
      kind: 'themes',
      name: 'Theme deep-dive',
    });
  });

  it('returns null when skipped or when the template was removed', async () => {
    const { sessions, draft, reportRows } = setup();
    await expect(sessions.getReportTemplate(org, draft())).resolves.toBeNull();
    const id = draft({ reportTemplateId: idOf(reports.custom) });
    reportRows.splice(
      reportRows.findIndex((r) => same(r._id, reports.custom._id)),
      1,
    );
    await expect(sessions.getReportTemplate(org, id)).resolves.toBeNull();
  });

  it("is scoped to the caller's organisation", async () => {
    const { sessions, draft } = setup();
    const id = draft({ orgId: ORG_B, reportTemplateId: idOf(reports.summary) });
    await expect(sessions.getReportTemplate(org, id)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
});

describe('seeding the Custom report template', () => {
  function seedWith(rows: Doc[]) {
    const model = {
      countDocuments: (f: Filter) =>
        Promise.resolve(rows.filter((r) => matches(r, f)).length),
      insertMany: jest.fn((docs: Doc[]) => {
        rows.push(...docs);
        return Promise.resolve(docs);
      }),
      updateOne: jest.fn(
        (f: Filter, u: { $setOnInsert: Doc }, o: { upsert: boolean }) => {
          if (!rows.some((r) => matches(r, f)) && o.upsert) {
            rows.push({ ...u.$setOnInsert });
          }
          return Promise.resolve({});
        },
      ),
    };
    const unused = {} as never;
    const seed = new SeedService(
      unused,
      unused,
      unused,
      unused,
      unused,
      unused,
      unused,
      model as never,
      unused,
    );
    const run = () =>
      (
        seed as unknown as { ensureSystemTemplates(): Promise<void> }
      ).ensureSystemTemplates();
    return { run, rows, model };
  }

  it('seeds Summary, Themes, Scores and Custom into an empty database', async () => {
    const { run, rows } = seedWith([]);
    await run();
    expect(rows.map((r) => r.kind).sort()).toEqual([
      'custom',
      'scores',
      'summary',
      'themes',
    ]);
  });

  it('adds Custom to an existing install once, without touching the others', async () => {
    const existing = [
      { orgId: null, kind: 'summary', name: 'Executive summary' },
      { orgId: null, kind: 'themes', name: 'Theme deep-dive' },
      { orgId: null, kind: 'scores', name: 'Scorecard' },
    ];
    const { run, rows, model } = seedWith([...existing]);
    await run();
    await run();
    expect(model.insertMany).not.toHaveBeenCalled();
    expect(rows.filter((r) => r.kind === 'custom')).toHaveLength(1);
    expect(rows).toHaveLength(4);
  });
});
