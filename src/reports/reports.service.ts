import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import type { FeedbackSession, ReportTemplate, SessionReport } from '@pulsefeedback/shared';
import { AiService } from '../ai/ai.service';
import { normalizeBlockedTopics } from '../ai/topic-guardrail';
import { Response, ResponseDocument } from '../schemas/response.schema';
import { SessionReportDocument, SessionReportEntity } from '../schemas/session-report.schema';
import { SessionsService } from '../sessions/sessions.service';
import { TemplatesService } from '../templates/templates.service';
import type { SurveyReportContext } from './survey-report-synthesis';

type Actor = { userId: string; orgId: string };

/** Used only when an org has no summary template for surveys at all. */
const BUILT_IN_SUMMARY: Pick<ReportTemplate, 'name' | 'kind'> & { id: null } = {
  id: null,
  name: 'Survey summary',
  kind: 'summary',
};

@Injectable()
export class ReportsService {
  constructor(
    @InjectModel(SessionReportEntity.name)
    private readonly reports: Model<SessionReportDocument>,
    @InjectModel(Response.name)
    private readonly responses: Model<ResponseDocument>,
    private readonly sessionsService: SessionsService,
    private readonly templatesService: TemplatesService,
    private readonly ai: AiService,
  ) {}

  /** The org's session, or 404 — an unknown id and another org's session look identical. */
  private async requireSession(orgId: string, sessionId: string): Promise<FeedbackSession> {
    if (!Types.ObjectId.isValid(sessionId)) throw new NotFoundException('Session not found');
    return this.sessionsService.getOne(orgId, sessionId);
  }

  /**
   * Template precedence: explicit override → the session's own → the org's/system summary template
   * for surveys → a built-in summary. An id that isn't usable is a 400, never a silent fallback.
   */
  private async resolveTemplate(
    orgId: string,
    session: FeedbackSession,
    overrideId?: string | null,
  ): Promise<Pick<ReportTemplate, 'name' | 'kind'> & { id: string | null }> {
    const wanted = overrideId || session.reportTemplateId;
    if (wanted) {
      const t = await this.templatesService.findReportTemplate(orgId, wanted);
      if (!t) throw new BadRequestException('Report template not found');
      if (!t.sessionTypes.includes('survey')) {
        throw new BadRequestException('That report template cannot be used for surveys');
      }
      return { id: t.id, name: t.name, kind: t.kind };
    }
    const { items } = await this.templatesService.listReportTemplates(orgId, 'survey');
    const summary = items.find((t) => t.kind === 'summary');
    return summary ? { id: summary.id, name: summary.name, kind: summary.kind } : BUILT_IN_SUMMARY;
  }

  async generate(
    actor: Actor,
    sessionId: string,
    input: { reportTemplateId?: string | null } = {},
  ): Promise<SessionReport> {
    const session = await this.requireSession(actor.orgId, sessionId);

    if (session.type !== 'survey') {
      throw new BadRequestException('Reports can only be generated for survey sessions');
    }
    if (session.status !== 'completed') {
      throw new BadRequestException(
        `The survey must be completed before a report can be generated (it is ${session.status})`,
      );
    }

    const submitted = await this.responses
      .find({ sessionId: new Types.ObjectId(sessionId), orgId: new Types.ObjectId(actor.orgId) })
      .lean();
    if (!submitted.length) {
      throw new BadRequestException('This survey has no submitted responses to report on');
    }

    const template = await this.resolveTemplate(actor.orgId, session, input.reportTemplateId);

    // Answers only — never user ids — so findings can't be traced to a respondent.
    const answers: Record<string, string[]> = {};
    for (const r of submitted) {
      for (const a of r.answers ?? []) (answers[a.topicId] ??= []).push(a.text);
    }

    const ctx: SurveyReportContext = {
      title: session.title,
      goalPrompt: session.goalPrompt,
      tone: session.tone,
      engagementMetrics: session.engagementMetrics ?? [],
      template: { name: template.name, kind: template.kind },
      topics: [...(session.topics ?? [])].sort((a, b) => a.order - b.order),
      invited: Math.max(session.progress?.invited ?? 0, submitted.length),
      responded: submitted.length,
      answers,
      blockedTopics: normalizeBlockedTopics(session.blockedTopics),
    };

    const { content, source } = await this.ai.generateSurveyReport(ctx, actor.orgId);
    const percent = Math.min(100, Math.round((ctx.responded / ctx.invited) * 100));

    const doc = await this.reports
      .findOneAndUpdate(
        { orgId: new Types.ObjectId(actor.orgId), sessionId: new Types.ObjectId(sessionId) },
        {
          $set: {
            sessionTitle: session.title,
            templateId: template.id,
            templateName: template.name,
            templateKind: template.kind,
            source,
            generatedAt: new Date(),
            generatedBy: new Types.ObjectId(actor.userId),
            participation: { invited: ctx.invited, responded: ctx.responded, percent },
            executiveSummary: content.executiveSummary,
            themes: content.themes,
            topicFindings: content.topicFindings,
            recommendedActions: content.recommendedActions,
          },
          $inc: { version: 1 },
        },
        { upsert: true, new: true, setDefaultsOnInsert: true },
      )
      .lean();
    return this.toDto(doc as unknown as Record<string, unknown>);
  }

  /** The stored report, so the dashboard can render it immediately and on reload. */
  async getForSession(orgId: string, sessionId: string): Promise<SessionReport> {
    await this.requireSession(orgId, sessionId);
    const doc = await this.reports
      .findOne({ orgId: new Types.ObjectId(orgId), sessionId: new Types.ObjectId(sessionId) })
      .lean();
    if (!doc) throw new NotFoundException('No report has been generated for this session yet');
    return this.toDto(doc as unknown as Record<string, unknown>);
  }

  private toDto(d: Record<string, unknown>): SessionReport {
    const when = d.generatedAt instanceof Date ? d.generatedAt : new Date();
    return {
      id: String(d._id),
      sessionId: String(d.sessionId),
      sessionTitle: String(d.sessionTitle ?? ''),
      templateId: (d.templateId as string | null) ?? null,
      templateName: String(d.templateName ?? ''),
      templateKind: (d.templateKind as SessionReport['templateKind']) ?? 'summary',
      source: (d.source as SessionReport['source']) ?? 'heuristic',
      version: typeof d.version === 'number' ? d.version : 1,
      generatedAt: when.toISOString(),
      generatedBy: String(d.generatedBy ?? ''),
      participation: (d.participation as SessionReport['participation']) ?? {
        invited: 0,
        responded: 0,
        percent: 0,
      },
      executiveSummary: String(d.executiveSummary ?? ''),
      themes: Array.isArray(d.themes) ? (d.themes as SessionReport['themes']) : [],
      topicFindings: Array.isArray(d.topicFindings)
        ? (d.topicFindings as SessionReport['topicFindings'])
        : [],
      recommendedActions: Array.isArray(d.recommendedActions)
        ? (d.recommendedActions as string[])
        : [],
    };
  }
}
