import { BadRequestException, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Model, Types } from 'mongoose';
import type { FeedbackSession, ReportTemplate } from '@pulsefeedback/shared';
import { AiService } from '../ai/ai.service';
import { KnowledgeBaseService } from '../ai/knowledge/knowledge-base.service';
import type { EmbeddingProvider } from '../ai/embedding/embedding-provider';
import { OrgService } from '../org/org.service';
import { KnowledgeChunkDocument } from '../schemas/knowledge-chunk.schema';
import { KnowledgeCollectionDocument } from '../schemas/knowledge-collection.schema';
import { KnowledgeSourceDocument } from '../schemas/knowledge-source.schema';
import { ReportsService } from './reports.service';
import {
  heuristicSurveyReport,
  parseReportContent,
  sanitizeReportContent,
  type SurveyReportContext,
} from './survey-report-synthesis';

const ORG = new Types.ObjectId().toString();
const OTHER_ORG = new Types.ObjectId().toString();
const SESSION = new Types.ObjectId().toString();
const USER = new Types.ObjectId().toString();
const actor = { userId: USER, orgId: ORG };

const SUMMARY_TEMPLATE: ReportTemplate = {
  id: new Types.ObjectId().toString(),
  orgId: null,
  name: 'Survey summary',
  description: '',
  kind: 'summary',
  sessionTypes: ['survey'],
};
const THEMES_TEMPLATE: ReportTemplate = {
  id: new Types.ObjectId().toString(),
  orgId: null,
  name: 'Theme explorer',
  description: '',
  kind: 'themes',
  sessionTypes: ['survey'],
};
const ONE_ON_ONE_ONLY: ReportTemplate = {
  id: new Types.ObjectId().toString(),
  orgId: null,
  name: '1:1 digest',
  description: '',
  kind: 'summary',
  sessionTypes: ['one_on_one'],
};

const TOPICS = [
  { id: 't1', title: 'Workload', order: 1 },
  { id: 't2', title: 'Growth', order: 2 },
];

function sessionDto(overrides: Partial<FeedbackSession> = {}): FeedbackSession {
  return {
    id: SESSION,
    orgId: ORG,
    title: 'Q3 pulse survey',
    type: 'survey',
    status: 'completed',
    goalPrompt: 'Understand team health',
    tone: null,
    topics: TOPICS,
    reportTemplateId: null,
    progress: { invited: 4, completed: 3, percent: 75, health: 'done' },
    engagementMetrics: ['Engagement'],
    blockedTopics: [],
    ...overrides,
  } as FeedbackSession;
}

const RESPONSES = [
  { userId: new Types.ObjectId(), answers: [
    { topicId: 't1', text: 'Deadlines keep slipping and the workload is heavy every sprint' },
    { topicId: 't2', text: 'I want more mentoring and a clear growth path' },
  ] },
  { userId: new Types.ObjectId(), answers: [
    { topicId: 't1', text: 'The workload is heavy, deadlines slip, I work most weekends' },
    { topicId: 't2', text: 'Mentoring would help; call me on 555-123-4567 to discuss growth' },
  ] },
  { userId: new Types.ObjectId(), answers: [
    { topicId: 't1', text: 'Workload feels manageable but deadlines are tight' },
    { topicId: 't2', text: 'Growth path is unclear, more mentoring please' },
  ] },
];

function emptyModel<T>(): Model<T> {
  const q = {
    select: jest.fn().mockReturnThis(),
    sort: jest.fn().mockReturnThis(),
    limit: jest.fn().mockReturnThis(),
    lean: jest.fn().mockResolvedValue([]),
  };
  return { find: jest.fn().mockReturnValue(q) } as unknown as Model<T>;
}

function makeAi(opts: { openAi?: boolean; orgBlocked?: string[] } = {}): AiService {
  const org = {
    get: jest.fn().mockResolvedValue({ aiSystemPrompt: null, blockedTopics: opts.orgBlocked ?? [] }),
  } as unknown as OrgService;
  const config = {
    get: jest.fn((k: string) => (opts.openAi && k === 'OPENAI_API_KEY' ? 'fake-key' : undefined)),
  } as unknown as ConfigService;
  const embeddings: EmbeddingProvider = {
    isConfigured: false,
    modelName: 'none',
    embed: jest.fn().mockResolvedValue([]),
  };
  return new AiService(
    config,
    new KnowledgeBaseService(
      org,
      emptyModel<KnowledgeSourceDocument>(),
      emptyModel<KnowledgeChunkDocument>(),
      embeddings,
      config,
      emptyModel<KnowledgeCollectionDocument>(),
    ),
  );
}

function makeService(
  opts: {
    session?: FeedbackSession;
    responses?: unknown[];
    templates?: ReportTemplate[];
    ai?: AiService;
  } = {},
) {
  const session = opts.session ?? sessionDto();
  const templates = opts.templates ?? [SUMMARY_TEMPLATE, THEMES_TEMPLATE, ONE_ON_ONE_ONLY];
  const sessionsService = {
    getOne: jest.fn(async (orgId: string, id: string) => {
      if (orgId !== session.orgId || id !== session.id) throw new NotFoundException('Session not found');
      return session;
    }),
  };
  const templatesService = {
    findReportTemplate: jest.fn(async (_org: string, id: string) => templates.find((t) => t.id === id) ?? null),
    listReportTemplates: jest.fn(async (_org: string, type: string) => ({
      items: templates.filter((t) => t.sessionTypes.includes(type as 'survey')),
    })),
  };
  const responses = {
    find: jest.fn(() => ({ lean: async () => opts.responses ?? RESPONSES })),
  };
  // In-memory report store honouring upsert + $inc like Mongo.
  let stored: Record<string, unknown> | null = null;
  const reports = {
    findOneAndUpdate: jest.fn(
      (filter: { orgId: Types.ObjectId; sessionId: Types.ObjectId }, update: { $set: Record<string, unknown> }) => {
        stored = {
          ...(stored ?? { _id: new Types.ObjectId(), version: 0 }),
          orgId: filter.orgId,
          sessionId: filter.sessionId,
          ...update.$set,
          version: ((stored?.version as number) ?? 0) + 1,
        };
        return { lean: async () => stored };
      },
    ),
    findOne: jest.fn((filter: { orgId: Types.ObjectId }) => ({
      lean: async () => (stored && String(stored.orgId) === String(filter.orgId) ? stored : null),
    })),
  };
  const service = new ReportsService(
    reports as never,
    responses as never,
    sessionsService as never,
    templatesService as never,
    opts.ai ?? makeAi(),
  );
  return { service, reports, responses, templatesService, sessionsService };
}

afterEach(() => jest.restoreAllMocks());

describe('ReportsService.generate', () => {
  it('uses the default summary template, stores structured findings and returns them via get', async () => {
    const { service, reports } = makeService();

    const report = await service.generate(actor, SESSION);

    expect(report.templateName).toBe('Survey summary');
    expect(report.templateKind).toBe('summary');
    expect(report.templateId).toBe(SUMMARY_TEMPLATE.id);
    expect(report.source).toBe('heuristic');
    expect(report.version).toBe(1);
    expect(report.participation).toEqual({ invited: 4, responded: 3, percent: 75 });
    expect(report.executiveSummary).toMatch(/3 of 4 invited participants \(75%\)/);
    expect(report.executiveSummary).toContain('Q3 pulse survey');
    expect(report.themes.length).toBeGreaterThan(0);
    expect(report.themes.map((t) => t.title.toLowerCase())).toEqual(
      expect.arrayContaining(['deadlines']),
    );
    expect(report.topicFindings.map((f) => [f.topicId, f.responseCount])).toEqual([
      ['t1', 3],
      ['t2', 3],
    ]);
    expect(report.topicFindings[0].highlights.length).toBeGreaterThan(0);
    expect(report.recommendedActions.length).toBeGreaterThan(1);

    // Persisted in the (org, session) slot…
    const filter = reports.findOneAndUpdate.mock.calls[0][0];
    expect(String(filter.orgId)).toBe(ORG);
    expect(String(filter.sessionId)).toBe(SESSION);
    // …and available on reload.
    const again = await service.getForSession(ORG, SESSION);
    expect(again).toEqual(report);
  });

  it("prefers the session's own template, and an explicit override over both", async () => {
    const own = makeService({ session: sessionDto({ reportTemplateId: THEMES_TEMPLATE.id }) });
    expect((await own.service.generate(actor, SESSION)).templateName).toBe('Theme explorer');

    const override = makeService({ session: sessionDto({ reportTemplateId: THEMES_TEMPLATE.id }) });
    const r = await override.service.generate(actor, SESSION, { reportTemplateId: SUMMARY_TEMPLATE.id });
    expect(r.templateName).toBe('Survey summary');
  });

  it('falls back to a built-in summary when the org has no summary template for surveys', async () => {
    const { service } = makeService({ templates: [ONE_ON_ONE_ONLY] });
    const r = await service.generate(actor, SESSION);
    expect(r.templateName).toBe('Survey summary');
    expect(r.templateId).toBeNull();
  });

  it('rejects an unknown template or one that does not support surveys (400, no silent fallback)', async () => {
    const { service, reports } = makeService();
    await expect(
      service.generate(actor, SESSION, { reportTemplateId: new Types.ObjectId().toString() }),
    ).rejects.toThrow(/template not found/i);
    await expect(
      service.generate(actor, SESSION, { reportTemplateId: ONE_ON_ONE_ONLY.id }),
    ).rejects.toThrow(/cannot be used for surveys/i);
    expect(reports.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it.each(['draft', 'scheduled', 'ongoing', 'archived'] as const)(
    'rejects a %s survey (must be completed) without storing anything',
    async (status) => {
      const { service, reports } = makeService({ session: sessionDto({ status }) });
      await expect(service.generate(actor, SESSION)).rejects.toBeInstanceOf(BadRequestException);
      await expect(service.generate(actor, SESSION)).rejects.toThrow(/must be completed/i);
      expect(reports.findOneAndUpdate).not.toHaveBeenCalled();
    },
  );

  it('rejects a 1:1 session (surveys only)', async () => {
    const { service } = makeService({ session: sessionDto({ type: 'one_on_one' }) });
    await expect(service.generate(actor, SESSION)).rejects.toThrow(/only be generated for survey/i);
  });

  it('rejects a completed survey with zero submitted responses', async () => {
    const { service, reports } = makeService({ responses: [] });
    await expect(service.generate(actor, SESSION)).rejects.toThrow(/no submitted responses/i);
    expect(reports.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it("is org-scoped: another org's caller (or a malformed id) gets 404, never the report", async () => {
    const { service, responses } = makeService();
    await expect(service.generate({ userId: USER, orgId: OTHER_ORG }, SESSION)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(service.generate(actor, 'not-an-id')).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.getForSession(OTHER_ORG, SESSION)).rejects.toBeInstanceOf(NotFoundException);
    expect(responses.find).not.toHaveBeenCalled();
  });

  it('getForSession is a 404 until a report has been generated', async () => {
    const { service } = makeService();
    await expect(service.getForSession(ORG, SESSION)).rejects.toThrow(/No report has been generated/i);
  });

  it('regenerating replaces the findings and bumps the version', async () => {
    const { service } = makeService();
    expect((await service.generate(actor, SESSION)).version).toBe(1);
    expect((await service.generate(actor, SESSION)).version).toBe(2);
    expect((await service.getForSession(ORG, SESSION)).version).toBe(2);
  });

  it('never exposes respondent identity or raw PII', async () => {
    const { service } = makeService();
    const json = JSON.stringify(await service.generate(actor, SESSION));
    for (const r of RESPONSES) expect(json).not.toContain(r.userId.toString());
    expect(json).not.toContain('555-123-4567');
  });

  it('applies the session and org blocked topics to the report', async () => {
    const { service } = makeService({
      session: sessionDto({ blockedTopics: ['mentoring'] }),
      ai: makeAi({ orgBlocked: ['weekends'] }),
    });
    const json = JSON.stringify(await service.generate(actor, SESSION)).toLowerCase();
    expect(json).not.toContain('mentoring');
    expect(json).not.toContain('weekends');
  });
});

describe('AiService.generateSurveyReport — model path', () => {
  const modelReport = {
    executiveSummary: 'Participants report heavy workload and want growth support.',
    themes: [{ title: 'Workload', summary: 'Heavy and persistent.', mentions: 3 }],
    topicFindings: [
      { topicId: 't1', summary: 'Workload is the main pain point.', highlights: ['deadlines keep slipping'] },
      { topicId: 'invented', summary: 'ignored', highlights: [] },
    ],
    recommendedActions: ['Rebalance sprint scope.'],
  };

  function mockModel(content: unknown) {
    return jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({ choices: [{ message: { content: JSON.stringify(content) } }] }),
    } as Response);
  }

  it('uses the model output, anchored to the real topics, and sends only redacted answers', async () => {
    const spy = mockModel(modelReport);
    const { service } = makeService({ ai: makeAi({ openAi: true }) });

    const report = await service.generate(actor, SESSION);

    expect(report.source).toBe('openai');
    expect(report.executiveSummary).toBe(modelReport.executiveSummary);
    expect(report.topicFindings.map((f) => f.topicId)).toEqual(['t1', 't2']); // invented id dropped
    expect(report.topicFindings[1].responseCount).toBe(3);

    const sent = (spy.mock.calls[0][1] as { body: string }).body;
    expect(sent).toContain('Survey summary');
    expect(sent).not.toContain('555-123-4567'); // PII redacted before leaving the platform
    for (const r of RESPONSES) expect(sent).not.toContain(r.userId.toString());
  });

  it('falls back to the deterministic report when the model is unusable or leaks a blocked topic', async () => {
    mockModel({ nonsense: true });
    const bad = makeService({ ai: makeAi({ openAi: true }) });
    expect((await bad.service.generate(actor, SESSION)).source).toBe('heuristic');

    jest.restoreAllMocks();
    mockModel({ ...modelReport, executiveSummary: 'Everyone wants a bigger salary.' });
    const leaky = makeService({
      session: sessionDto({ blockedTopics: ['salary'] }),
      ai: makeAi({ openAi: true }),
    });
    const r = await leaky.service.generate(actor, SESSION);
    expect(r.source).toBe('heuristic');
    expect(JSON.stringify(r).toLowerCase()).not.toContain('salary');
  });

  it('never sends answers that name a blocked topic to the model', async () => {
    const spy = mockModel(modelReport);
    const { service } = makeService({
      session: sessionDto({ blockedTopics: ['mentoring'] }),
      ai: makeAi({ openAi: true }),
    });
    await service.generate(actor, SESSION);
    const body = JSON.parse((spy.mock.calls[0][1] as { body: string }).body) as {
      messages: { role: string; content: string }[];
    };
    // The guardrail instruction may name the subject; the respondents' answers must not carry it.
    const userContent = body.messages.find((m) => m.role === 'user')!.content.toLowerCase();
    expect(userContent).not.toContain('mentoring');
    expect(userContent).toContain('deadlines'); // other answers are still sent
  });
});

describe('survey-report-synthesis', () => {
  const ctx: SurveyReportContext = {
    title: 'S',
    goalPrompt: null,
    tone: null,
    engagementMetrics: [],
    template: { name: 'Themes', kind: 'themes' },
    topics: TOPICS,
    invited: 10,
    responded: 3,
    answers: { t1: ['alpha beta gamma', 'alpha beta delta', 'alpha epsilon zeta'], t2: [] },
    blockedTopics: [],
  };

  it('ranks themes by distinct answers, flags low participation and handles unanswered topics', () => {
    const out = heuristicSurveyReport(ctx);
    expect(out.themes[0]).toMatchObject({ title: 'Alpha', mentions: 3 });
    expect(out.topicFindings[1]).toMatchObject({ responseCount: 0, summary: 'No responses to this question.' });
    expect(out.recommendedActions.join(' ')).toMatch(/below 60%/);
    expect(out.executiveSummary).toMatch(/3 of 10 invited participants \(30%\)/);
  });

  it('the themes template surfaces more themes than summary', () => {
    const many = {
      ...ctx,
      answers: { t1: Array.from({ length: 6 }, () => 'one two three four five six seven eight nine ten') },
    };
    expect(heuristicSurveyReport(many).themes).toHaveLength(8);
    expect(heuristicSurveyReport({ ...many, template: { name: 'S', kind: 'summary' } }).themes).toHaveLength(5);
  });

  it('parseReportContent rejects non-reports; sanitize drops blocked text', () => {
    expect(parseReportContent(null, ctx)).toBeNull();
    expect(parseReportContent({ themes: [] }, ctx)).toBeNull();
    const clean = sanitizeReportContent(
      {
        executiveSummary: 'All about salary.',
        themes: [{ title: 'Salary', summary: 'x', mentions: 1 }, { title: 'Hours', summary: 'y', mentions: 1 }],
        topicFindings: [],
        recommendedActions: ['Review salary bands', 'Fix hours'],
      },
      ['salary'],
    );
    expect(clean.executiveSummary).not.toMatch(/salary/i);
    expect(clean.themes.map((t) => t.title)).toEqual(['Hours']);
    expect(clean.recommendedActions).toEqual(['Fix hours']);
  });
});
