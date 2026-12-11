import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { FeedbackSession, ReportTemplate, SessionReport } from '@pulsefeedback/shared';
import { AiService } from '../ai/ai.service';
import { normalizeBlockedTopics } from '../ai/topic-guardrail';
import { isDbId } from '../prisma/id.util';
import { PrismaService } from '../prisma/prisma.service';
import { SessionsService } from '../sessions/sessions.service';
import { TemplatesService } from '../templates/templates.service';
import type { SurveyReportContext } from './survey-report-synthesis';

type Actor = { userId: string; orgId: string };

const BUILT_IN_SUMMARY: Pick<ReportTemplate, 'name' | 'kind'> & { id: null } = {
  id: null,
  name: 'Survey summary',
  kind: 'summary',
};

@Injectable()
export class ReportsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly sessionsService: SessionsService,
    private readonly templatesService: TemplatesService,
    private readonly ai: AiService,
  ) {}

  private async requireSession(orgId: string, sessionId: string): Promise<FeedbackSession> {
    if (!isDbId(sessionId)) throw new NotFoundException('Session not found');
    return this.sessionsService.getOne(orgId, sessionId);
  }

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

    const submitted = await this.prisma.response.findMany({
      where: { sessionId, orgId: actor.orgId },
    });
    if (!submitted.length) {
      throw new BadRequestException('This survey has no submitted responses to report on');
    }

    const template = await this.resolveTemplate(actor.orgId, session, input.reportTemplateId);

    const answers: Record<string, string[]> = {};
    for (const r of submitted) {
      const rows = Array.isArray(r.answers) ? (r.answers as { topicId: string; text: string }[]) : [];
      for (const a of rows) (answers[a.topicId] ??= []).push(a.text);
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
    const participation = { invited: ctx.invited, responded: ctx.responded, percent };

    const existing = await this.prisma.sessionReport.findUnique({
      where: { orgId_sessionId: { orgId: actor.orgId, sessionId } },
    });

    const doc = existing
      ? await this.prisma.sessionReport.update({
          where: { id: existing.id },
          data: {
            sessionTitle: session.title,
            templateId: template.id,
            templateName: template.name,
            templateKind: template.kind,
            source,
            generatedAt: new Date(),
            generatedBy: actor.userId,
            participation,
            executiveSummary: content.executiveSummary,
            themes: content.themes as unknown as Prisma.InputJsonValue,
            topicFindings: content.topicFindings as unknown as Prisma.InputJsonValue,
            recommendedActions: content.recommendedActions,
            version: { increment: 1 },
          },
        })
      : await this.prisma.sessionReport.create({
          data: {
            orgId: actor.orgId,
            sessionId,
            sessionTitle: session.title,
            templateId: template.id,
            templateName: template.name,
            templateKind: template.kind,
            source,
            generatedAt: new Date(),
            generatedBy: actor.userId,
            participation,
            executiveSummary: content.executiveSummary,
            themes: content.themes as unknown as Prisma.InputJsonValue,
            topicFindings: content.topicFindings as unknown as Prisma.InputJsonValue,
            recommendedActions: content.recommendedActions,
            version: 1,
          },
        });

    return this.toDto(doc);
  }

  async getForSession(orgId: string, sessionId: string): Promise<SessionReport> {
    await this.requireSession(orgId, sessionId);
    const doc = await this.prisma.sessionReport.findUnique({
      where: { orgId_sessionId: { orgId, sessionId } },
    });
    if (!doc) throw new NotFoundException('No report has been generated for this session yet');
    return this.toDto(doc);
  }

  private toDto(d: {
    id: string;
    sessionId: string;
    sessionTitle: string;
    templateId: string | null;
    templateName: string;
    templateKind: string;
    source: string;
    version: number;
    generatedAt: Date;
    generatedBy: string;
    participation: unknown;
    executiveSummary: string;
    themes: unknown;
    topicFindings: unknown;
    recommendedActions: string[];
  }): SessionReport {
    return {
      id: d.id,
      sessionId: d.sessionId,
      sessionTitle: d.sessionTitle,
      templateId: d.templateId,
      templateName: d.templateName,
      templateKind: d.templateKind as SessionReport['templateKind'],
      source: d.source as SessionReport['source'],
      version: d.version,
      generatedAt: d.generatedAt.toISOString(),
      generatedBy: d.generatedBy,
      participation: (d.participation as SessionReport['participation']) ?? {
        invited: 0,
        responded: 0,
        percent: 0,
      },
      executiveSummary: d.executiveSummary,
      themes: Array.isArray(d.themes) ? (d.themes as SessionReport['themes']) : [],
      topicFindings: Array.isArray(d.topicFindings)
        ? (d.topicFindings as SessionReport['topicFindings'])
        : [],
      recommendedActions: d.recommendedActions ?? [],
    };
  }
}