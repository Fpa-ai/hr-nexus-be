import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import {
  sessionFilterToQuery,
  sessionJoinPath,
  type CreateEntryMode,
  type FeedbackSession,
  type LaunchSessionResult,
  type ReportTemplate,
  type SessionBoardFilter,
  type SessionJoinInfo,
  type SessionListResponse,
  type SessionSortBy,
  type SessionStatus,
  type SessionType,
  type WizardStep,
} from '@pulsefeedback/shared';
import { normalizeBlockedTopics } from '../ai/topic-guardrail';
import { isDbId } from '../prisma/id.util';
import { PrismaService } from '../prisma/prisma.service';
import { sessionToFeedbackSession } from '../prisma/session-map.util';
import { ContactsService } from '../contacts/contacts.service';
import {
  TemplatesService,
  type TemplateActor,
} from '../templates/templates.service';
import { CreateDraftDto, UpdateDraftDto } from './dto/session-draft.dto';

export type ListSessionsInput = {
  orgId: string;
  type?: SessionType;
  filter?: SessionBoardFilter;
  sortBy?: SessionSortBy;
  search?: string;
  limit?: number;
};

export type Actor = {
  userId: string;
  orgId: string;
  name: string;
};

@Injectable()
export class SessionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly contactsService: ContactsService,
    private readonly templatesService: TemplatesService,
  ) {}

  async list(input: ListSessionsInput): Promise<SessionListResponse> {
    const limit = Math.min(input.limit ?? 50, 100);
    const where: Prisma.SessionWhereInput = { orgId: input.orgId };

    if (input.type) where.type = input.type;

    if (input.filter) {
      const mapped = sessionFilterToQuery(input.filter);
      if (mapped.status) where.status = mapped.status;
      if (mapped.favorite !== undefined) where.favorite = mapped.favorite;
    }

    if (input.search?.trim()) {
      where.title = { contains: input.search.trim(), mode: 'insensitive' };
    }

    const docs = await this.prisma.session.findMany({
      where,
      orderBy: this.resolveSort(input.sortBy),
      take: limit,
    });
    const items = docs.map((d) => sessionToFeedbackSession(d));

    return {
      items,
      columns: {
        one_on_one: items.filter((s) => s.type === 'one_on_one'),
        survey: items.filter((s) => s.type === 'survey'),
      },
    };
  }

  async getOne(orgId: string, id: string): Promise<FeedbackSession> {
    const doc = await this.prisma.session.findFirst({ where: { id, orgId } });
    if (!doc) throw new NotFoundException('Session not found');
    return sessionToFeedbackSession(doc);
  }

  async createDraft(actor: Actor, dto: CreateDraftDto): Promise<FeedbackSession> {
    const entryMode: CreateEntryMode = dto.entryMode ?? 'blank';
    const wizardStep: WizardStep =
      dto.wizardStep ??
      (entryMode === 'quick_create' ? 'schedule' : 'choose_type');

    const doc = await this.prisma.session.create({
      data: {
        orgId: actor.orgId,
        title: dto.title?.trim() || 'Untitled session',
        type: dto.type ?? 'one_on_one',
        status: 'draft',
        createdBy: actor.userId,
        createdByName: actor.name,
        goalPrompt: dto.goalPrompt ?? null,
        wizardStep,
        entryMode,
      },
    });

    return sessionToFeedbackSession(doc);
  }

  private async ownedCollectionIds(orgId: string, ids: string[]): Promise<string[]> {
    const unique = [...new Set(ids)].filter((id) => isDbId(id));
    if (!unique.length) return [];
    const owned = await this.prisma.knowledgeCollection.findMany({
      where: { orgId, id: { in: unique } },
      select: { id: true },
    });
    const ownedSet = new Set(owned.map((d) => d.id));
    return unique.filter((id) => ownedSet.has(id));
  }

  async updateDraft(
    orgId: string,
    id: string,
    dto: UpdateDraftDto,
  ): Promise<FeedbackSession> {
    const existing = await this.prisma.session.findFirst({ where: { id, orgId } });
    if (!existing) throw new NotFoundException('Session not found');

    const data: Prisma.SessionUpdateInput = {};

    if (dto.title !== undefined) data.title = dto.title.trim() || 'Untitled session';
    if (dto.type !== undefined) data.type = dto.type;
    if (dto.goalPrompt !== undefined) data.goalPrompt = dto.goalPrompt;
    if (dto.tone !== undefined) data.tone = dto.tone;
    if (dto.topics !== undefined) data.topics = dto.topics as unknown as Prisma.InputJsonValue;
    if (dto.wizardStep !== undefined) data.wizardStep = dto.wizardStep;
    if (dto.participantIds !== undefined) {
      data.participantIds = dto.participantIds;
      const progress = (existing.progress as Record<string, unknown>) ?? {};
      data.progress = {
        ...progress,
        invited: dto.participantIds.length,
      } as Prisma.InputJsonValue;
    }
    if (dto.reportTemplateId !== undefined) {
      if (dto.reportTemplateId !== null) {
        const type = dto.type ?? existing.type;
        await this.assertReportTemplate(orgId, dto.reportTemplateId, type as SessionType);
      }
      data.reportTemplateId = dto.reportTemplateId;
    } else if (dto.type !== undefined && existing.reportTemplateId) {
      const template = await this.templatesService.findReportTemplate(
        orgId,
        existing.reportTemplateId,
      );
      if (!template?.sessionTypes.includes(dto.type)) {
        data.reportTemplateId = null;
      }
    }
    if (dto.startAt !== undefined) data.startAt = dto.startAt ? new Date(dto.startAt) : null;
    if (dto.endAt !== undefined) data.endAt = dto.endAt ? new Date(dto.endAt) : null;
    if (dto.status !== undefined) data.status = dto.status;
    if (dto.participantTitle !== undefined) data.participantTitle = dto.participantTitle;
    if (dto.participantDescription !== undefined) {
      data.participantDescription = dto.participantDescription;
    }
    if (dto.welcomeMessage !== undefined) data.welcomeMessage = dto.welcomeMessage;
    if (dto.anonymous !== undefined) data.anonymous = dto.anonymous;
    if (dto.engagementMetrics !== undefined) data.engagementMetrics = dto.engagementMetrics;
    if (dto.knowledgeCollectionIds !== undefined) {
      data.knowledgeCollectionIds = await this.ownedCollectionIds(
        orgId,
        dto.knowledgeCollectionIds,
      );
    }
    if (dto.blockedTopics !== undefined) {
      data.blockedTopics = normalizeBlockedTopics(dto.blockedTopics);
    }
    if (dto.invitation !== undefined) {
      const inv = (existing.invitation as Record<string, string>) ?? {};
      data.invitation = {
        subject: dto.invitation.subject ?? inv.subject ?? '',
        header: dto.invitation.header ?? inv.header ?? '',
        body: dto.invitation.body ?? inv.body ?? '',
      };
    }

    if (dto.type !== undefined && dto.type !== existing.type) {
      data.sessionTemplateId = null;
    }

    const doc = await this.prisma.session.update({
      where: { id },
      data,
    });
    return sessionToFeedbackSession(doc);
  }

  private async assertReportTemplate(
    orgId: string,
    reportTemplateId: string,
    type: SessionType,
  ): Promise<ReportTemplate> {
    const template = await this.templatesService.findReportTemplate(
      orgId,
      reportTemplateId,
    );
    if (!template) throw new BadRequestException('Report template not found');
    if (!template.sessionTypes.includes(type)) {
      throw new BadRequestException(
        `"${template.name}" reports are not available for ${type === 'survey' ? 'Survey' : '1:1'} sessions`,
      );
    }
    return template;
  }

  async getReportTemplate(orgId: string, id: string): Promise<ReportTemplate | null> {
    const session = await this.getOne(orgId, id);
    if (!session.reportTemplateId) return null;
    return this.templatesService.findReportTemplate(orgId, session.reportTemplateId);
  }

  async applyTemplate(
    actor: TemplateActor,
    id: string,
    templateId: string,
  ): Promise<FeedbackSession> {
    const session = await this.getOne(actor.orgId, id);
    if (session.status !== 'draft') {
      throw new BadRequestException(
        'Templates can only be applied while the session is a draft',
      );
    }
    const template = await this.templatesService.getSessionTemplate(actor, templateId);
    if ((template.status ?? 'published') !== 'published') {
      throw new BadRequestException(
        'Only published templates can be used for a session',
      );
    }
    if (template.sessionType !== session.type) {
      const label = (t: SessionType) => (t === 'survey' ? 'Survey' : '1:1');
      throw new BadRequestException(
        `"${template.name}" is a ${label(template.sessionType)} template and cannot be used for a ${label(session.type)} session`,
      );
    }

    const doc = await this.prisma.session.updateMany({
      where: { id, orgId: actor.orgId, status: 'draft' },
      data: {
        title: template.name.trim() || session.title,
        goalPrompt:
          template.goalPrompt?.trim() || template.description.trim() || null,
        ...(template.tone ? { tone: template.tone } : {}),
        topics: template.topics.map((t, i) => ({
          id: t.id,
          title: t.title,
          order: i + 1,
          ...(t.responseType ? { responseType: t.responseType } : {}),
          ...(t.options?.length ? { options: [...t.options] } : {}),
        })) as unknown as Prisma.InputJsonValue,
        sessionTemplateId: template.id,
      },
    });
    if (doc.count === 0) throw new NotFoundException('Session not found');
    return this.getOne(actor.orgId, id);
  }

  async launch(
    orgId: string,
    id: string,
    body: { startAt?: string | null; endAt?: string | null },
  ): Promise<LaunchSessionResult> {
    const existing = await this.getOne(orgId, id);
    if (!existing.title?.trim()) {
      throw new BadRequestException('Title is required before launch');
    }

    const startAt =
      body.startAt ?? existing.startAt ?? new Date().toISOString();
    const endAt =
      body.endAt ??
      existing.endAt ??
      new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();

    const startMs = new Date(startAt).getTime();
    const endMs = new Date(endAt).getTime();
    if (Number.isNaN(startMs) || Number.isNaN(endMs)) {
      throw new BadRequestException('Invalid start or end date');
    }
    if (endMs <= startMs) {
      throw new BadRequestException('End must be after start');
    }

    const status: SessionStatus = startMs > Date.now() ? 'scheduled' : 'ongoing';

    const session = await this.updateDraft(orgId, id, {
      startAt,
      endAt,
      status,
      wizardStep: 'schedule',
    });

    const contacts = await this.contactsService.findByIds(
      orgId,
      existing.participantIds,
    );
    const userIdByContactId = new Map(contacts.map((c) => [c.id, c.userId]));
    const assignedUserIds = [
      ...new Set(
        existing.participantIds
          .map((contactId) => userIdByContactId.get(contactId) ?? null)
          .filter((userId): userId is string => userId !== null),
      ),
    ];

    const progress = { ...session.progress, invited: assignedUserIds.length };
    await this.prisma.session.update({
      where: { id },
      data: {
        assignedUserIds,
        progress: progress as Prisma.InputJsonValue,
      },
    });
    session.assignedUserIds = assignedUserIds;
    session.progress = progress;
    session.participantCount = assignedUserIds.length;

    const joinPath = sessionJoinPath(session);
    const employeeBase = this.config.get<string>(
      'EMPLOYEE_APP_URL',
      'http://localhost:3001',
    );
    return {
      session,
      joinPath,
      joinUrl: `${employeeBase.replace(/\/$/, '')}${joinPath}`,
    };
  }

  async softActivateIfDue(id: string): Promise<FeedbackSession | null> {
    const doc = await this.prisma.session.findUnique({ where: { id } });
    if (!doc) return null;
    if (doc.status !== 'scheduled') {
      return sessionToFeedbackSession(doc);
    }
    const start = doc.startAt ? new Date(doc.startAt) : null;
    if (start && !Number.isNaN(start.getTime()) && start.getTime() <= Date.now()) {
      const updated = await this.prisma.session.update({
        where: { id },
        data: { status: 'ongoing' },
      });
      return sessionToFeedbackSession(updated);
    }
    return sessionToFeedbackSession(doc);
  }

  isUserAssigned(
    session: Pick<FeedbackSession, 'assignedUserIds' | 'participantIds'>,
    userId: string,
  ): boolean {
    return (
      (session.assignedUserIds ?? []).includes(userId) ||
      (session.participantIds ?? []).includes(userId)
    );
  }

  acceptingResponses(session: Pick<FeedbackSession, 'status' | 'startAt' | 'endAt'>): boolean {
    return this.notAcceptingReason(session) === null;
  }

  notAcceptingReason(
    session: Pick<FeedbackSession, 'status' | 'startAt' | 'endAt'>,
  ): string | null {
    switch (session.status) {
      case 'draft':
        return 'Session is still a draft and is not open for responses';
      case 'scheduled':
        return 'Session has not started yet and is not open for responses';
      case 'ongoing':
        break;
      default:
        return 'Session is closed and no longer accepting responses';
    }
    const now = Date.now();
    if (session.startAt && new Date(session.startAt).getTime() > now) {
      return 'Session has not started yet and is not open for responses';
    }
    if (session.endAt && new Date(session.endAt).getTime() < now) {
      return 'Session has ended and is no longer accepting responses';
    }
    return null;
  }

  async getJoinInfo(id: string): Promise<SessionJoinInfo> {
    const activated = await this.softActivateIfDue(id);
    if (!activated) throw new NotFoundException('Session not found');
    if (!['ongoing', 'scheduled'].includes(activated.status)) {
      throw new BadRequestException('Session is not open for joining');
    }
    if (activated.endAt && new Date(activated.endAt).getTime() < Date.now()) {
      throw new BadRequestException('Session has ended');
    }
    return {
      id: activated.id,
      title: activated.title,
      type: activated.type,
      status: activated.status,
      topics: activated.topics,
      startAt: activated.startAt,
      endAt: activated.endAt,
      joinPath: sessionJoinPath(activated),
      acceptingResponses: this.acceptingResponses(activated),
    };
  }

  private resolveSort(sortBy?: SessionSortBy): Prisma.SessionOrderByWithRelationInput {
    switch (sortBy) {
      case 'startAt':
        return { startAt: 'asc' };
      case 'title':
        return { title: 'asc' };
      case 'updatedAt':
        return { updatedAt: 'desc' };
      case 'endAt':
      case 'custom':
      default:
        return { endAt: 'asc' };
    }
  }
}