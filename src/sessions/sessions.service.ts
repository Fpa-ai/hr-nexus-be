import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { FilterQuery, Model, Types } from 'mongoose';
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
import { Session, SessionDocument } from '../schemas/session.schema';
import {
  KnowledgeCollectionDocument,
  KnowledgeCollectionEntity,
} from '../schemas/knowledge-collection.schema';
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
    @InjectModel(Session.name)
    private readonly sessions: Model<SessionDocument>,
    private readonly config: ConfigService,
    private readonly contactsService: ContactsService,
    private readonly templatesService: TemplatesService,
    @InjectModel(KnowledgeCollectionEntity.name)
    private readonly kbCollections: Model<KnowledgeCollectionDocument>,
  ) {}

  async list(input: ListSessionsInput): Promise<SessionListResponse> {
    const limit = Math.min(input.limit ?? 50, 100);
    const mongoFilter: FilterQuery<SessionDocument> = {
      orgId: new Types.ObjectId(input.orgId),
    };

    if (input.type) mongoFilter.type = input.type;

    if (input.filter) {
      const mapped = sessionFilterToQuery(input.filter);
      if (mapped.status) mongoFilter.status = mapped.status;
      if (mapped.favorite !== undefined) mongoFilter.favorite = mapped.favorite;
    }

    if (input.search?.trim()) {
      mongoFilter.title = { $regex: input.search.trim(), $options: 'i' };
    }

    const sort = this.resolveSort(input.sortBy);
    const docs = await this.sessions
      .find(mongoFilter)
      .sort(sort)
      .limit(limit)
      .lean();
    const items = docs.map((d) => this.toDto(d));

    return {
      items,
      columns: {
        one_on_one: items.filter((s) => s.type === 'one_on_one'),
        survey: items.filter((s) => s.type === 'survey'),
      },
    };
  }

  async getOne(orgId: string, id: string): Promise<FeedbackSession> {
    const doc = await this.sessions
      .findOne({ _id: id, orgId: new Types.ObjectId(orgId) })
      .lean();
    if (!doc) throw new NotFoundException('Session not found');
    return this.toDto(doc);
  }

  async createDraft(
    actor: Actor,
    dto: CreateDraftDto,
  ): Promise<FeedbackSession> {
    const entryMode: CreateEntryMode = dto.entryMode ?? 'blank';
    const wizardStep: WizardStep =
      dto.wizardStep ??
      (entryMode === 'quick_create' ? 'schedule' : 'choose_type');

    const doc = await this.sessions.create({
      orgId: new Types.ObjectId(actor.orgId),
      title: dto.title?.trim() || 'Untitled session',
      type: dto.type ?? 'one_on_one',
      status: 'draft',
      startAt: null,
      endAt: null,
      createdBy: new Types.ObjectId(actor.userId),
      createdByName: actor.name,
      campaignId: null,
      progress: { invited: 0, completed: 0, percent: 0, health: 'no_schedule' },
      favorite: false,
      topics: [],
      goalPrompt: dto.goalPrompt ?? null,
      wizardStep,
      entryMode,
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
      knowledgeCollectionIds: [],
      blockedTopics: [],
    });

    return this.toDto(doc.toObject() as unknown as Record<string, unknown>);
  }

  /**
   * Keeps only the ids that are Knowledge Base collections of THIS org (deduped, order preserved).
   * Foreign-org, deleted and malformed ids are dropped, so a draft can never persist a scope
   * pointing at another org's collection. Archived collections are kept: archiving never removes
   * a collection's sources. An empty result means unscoped.
   */
  private async ownedCollectionIds(orgId: string, ids: string[]): Promise<string[]> {
    const unique = [...new Set(ids)].filter((id) => Types.ObjectId.isValid(id));
    if (!unique.length) return [];
    const owned = await this.kbCollections
      .find({
        _id: { $in: unique.map((id) => new Types.ObjectId(id)) },
        orgId: new Types.ObjectId(orgId),
      })
      .select('_id')
      .lean();
    const ownedSet = new Set(owned.map((d) => String(d._id)));
    return unique.filter((id) => ownedSet.has(id));
  }

  async updateDraft(
    orgId: string,
    id: string,
    dto: UpdateDraftDto,
  ): Promise<FeedbackSession> {
    const updates: Record<string, unknown> = {};
    if (dto.title !== undefined)
      updates.title = dto.title.trim() || 'Untitled session';
    if (dto.type !== undefined) updates.type = dto.type;
    if (dto.goalPrompt !== undefined) updates.goalPrompt = dto.goalPrompt;
    if (dto.tone !== undefined) updates.tone = dto.tone;
    if (dto.topics !== undefined) updates.topics = dto.topics;
    if (dto.wizardStep !== undefined) updates.wizardStep = dto.wizardStep;
    if (dto.participantIds !== undefined) {
      updates.participantIds = dto.participantIds;
      updates['progress.invited'] = dto.participantIds.length;
    }
    if (dto.reportTemplateId !== undefined) {
      // A chosen report template must exist for this org and suit the session type;
      // null means the step was skipped.
      if (dto.reportTemplateId !== null) {
        const type = dto.type ?? (await this.getOne(orgId, id)).type;
        await this.assertReportTemplate(orgId, dto.reportTemplateId, type);
      }
      updates.reportTemplateId = dto.reportTemplateId;
    } else if (dto.type !== undefined) {
      // e.g. a survey-only Scorecard no longer applies once the session becomes a 1:1.
      const saved = await this.sessions
        .findOne({ _id: id, orgId: new Types.ObjectId(orgId) })
        .lean();
      if (saved?.reportTemplateId) {
        const template = await this.templatesService.findReportTemplate(
          orgId,
          saved.reportTemplateId,
        );
        if (!template?.sessionTypes.includes(dto.type)) {
          updates.reportTemplateId = null;
        }
      }
    }
    if (dto.startAt !== undefined)
      updates.startAt = dto.startAt ? new Date(dto.startAt) : null;
    if (dto.endAt !== undefined)
      updates.endAt = dto.endAt ? new Date(dto.endAt) : null;
    if (dto.status !== undefined) updates.status = dto.status;
    if (dto.participantTitle !== undefined) updates.participantTitle = dto.participantTitle;
    if (dto.participantDescription !== undefined) {
      updates.participantDescription = dto.participantDescription;
    }
    if (dto.welcomeMessage !== undefined) updates.welcomeMessage = dto.welcomeMessage;
    if (dto.anonymous !== undefined) updates.anonymous = dto.anonymous;
    if (dto.engagementMetrics !== undefined) updates.engagementMetrics = dto.engagementMetrics;
    if (dto.knowledgeCollectionIds !== undefined) {
      updates.knowledgeCollectionIds = await this.ownedCollectionIds(
        orgId,
        dto.knowledgeCollectionIds,
      );
    }
    if (dto.blockedTopics !== undefined) {
      updates.blockedTopics = normalizeBlockedTopics(dto.blockedTopics);
    }
    if (dto.invitation !== undefined) {
      if (dto.invitation.subject !== undefined) updates['invitation.subject'] = dto.invitation.subject;
      if (dto.invitation.header !== undefined) updates['invitation.header'] = dto.invitation.header;
      if (dto.invitation.body !== undefined) updates['invitation.body'] = dto.invitation.body;
    }

    // A template only fits one session type, so changing the type drops the link.
    if (dto.type !== undefined) {
      await this.sessions.updateOne(
        { _id: id, orgId: new Types.ObjectId(orgId), type: { $ne: dto.type } },
        { $set: { sessionTemplateId: null } },
      );
    }

    const doc = await this.sessions
      .findOneAndUpdate(
        { _id: id, orgId: new Types.ObjectId(orgId) },
        { $set: updates },
        { new: true },
      )
      .lean();

    if (!doc) throw new NotFoundException('Session not found');
    return this.toDto(doc);
  }

  /** Throws 400 unless `reportTemplateId` is usable by this org for a `type` session. */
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

  /**
   * The report template saved on a session in Wizard S5, for report generation; null when
   * the step was skipped or the template no longer exists.
   */
  async getReportTemplate(
    orgId: string,
    id: string,
  ): Promise<ReportTemplate | null> {
    const session = await this.getOne(orgId, id);
    if (!session.reportTemplateId) return null;
    return this.templatesService.findReportTemplate(
      orgId,
      session.reportTemplateId,
    );
  }

  /**
   * Describe Session (S2): fills a draft from a session template — title, goal, tone and
   * topics (survey questions keep their response type and options). The template must be
   * one the actor can see (system, their org's, or their own private one), published,
   * and for the same session type as the draft.
   */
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
    // Org-scoped: another org's template is "not found", never applied.
    const template = await this.templatesService.getSessionTemplate(
      actor,
      templateId,
    );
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

    const doc = await this.sessions
      .findOneAndUpdate(
        { _id: id, orgId: new Types.ObjectId(actor.orgId), status: 'draft' },
        {
          $set: {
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
            })),
            sessionTemplateId: new Types.ObjectId(template.id),
          },
        },
        { new: true },
      )
      .lean();
    if (!doc) throw new NotFoundException('Session not found');
    return this.toDto(doc);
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

    // Future start → scheduled; now/past → ongoing (BullMQ start jobs come later).
    const status = startMs > Date.now() ? 'scheduled' : 'ongoing';

    const session = await this.updateDraft(orgId, id, {
      startAt,
      endAt,
      status,
      wizardStep: 'schedule',
    });

    // Resolve selected Contacts to their User accounts for employee-assignment matching.
    // participantIds stays Contact ids (S4 draft/resume depends on that); assignedUserIds
    // is the separate, resolved field responses/assignments key on. findByIds is org-scoped
    // and fills userId from the stored link or a same-org email match. Contacts with no
    // User account (userId === null) are skipped for now — account creation/invitation is
    // a future task, not handled here.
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

    await this.sessions.updateOne(
      { _id: id, orgId: new Types.ObjectId(orgId) },
      { $set: { assignedUserIds, 'progress.invited': assignedUserIds.length } },
    );
    session.assignedUserIds = assignedUserIds;
    session.progress = { ...session.progress, invited: assignedUserIds.length };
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

  /**
   * If a scheduled session's startAt has passed, flip to ongoing.
   * Stand-in for BullMQ *-start until schedulers land.
   */
  async softActivateIfDue(id: string): Promise<FeedbackSession | null> {
    const doc = await this.sessions.findById(id);
    if (!doc) return null;
    if (doc.status !== 'scheduled') {
      return this.toDto(doc.toObject() as unknown as Record<string, unknown>);
    }
    // Tolerate both Date instances and ISO strings; an unparseable value never activates.
    const start = doc.startAt ? new Date(doc.startAt) : null;
    if (start && !Number.isNaN(start.getTime()) && start.getTime() <= Date.now()) {
      doc.status = 'ongoing';
      await doc.save();
    }
    return this.toDto(doc.toObject() as unknown as Record<string, unknown>);
  }

  /**
   * Whether a User (employee) is assigned to a session. `assignedUserIds` (User ids resolved at
   * launch) is authoritative. `participantIds` holds Contact ids for real sessions, so it only
   * matches here for legacy/seeded sessions that stored User ids in it.
   */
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

  /**
   * Why a session can't take responses right now, or null when it can. Only `ongoing` sessions
   * inside their window accept responses (a due `scheduled` session must be soft-activated first
   * via softActivateIfDue). The message is safe to show to the caller.
   */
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
        // completed, archived, or any future terminal status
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

  private resolveSort(sortBy?: SessionSortBy): Record<string, 1 | -1> {
    switch (sortBy) {
      case 'startAt':
        return { startAt: 1 };
      case 'title':
        return { title: 1 };
      case 'updatedAt':
        return { updatedAt: -1 };
      case 'endAt':
      case 'custom':
      default:
        return { endAt: 1 };
    }
  }

  private toDto(d: Record<string, unknown>): FeedbackSession {
    const progress = (d.progress as FeedbackSession['progress']) ?? {
      invited: 0,
      completed: 0,
      percent: 0,
      health: 'no_schedule' as const,
    };
    const createdAt =
      d.createdAt instanceof Date
        ? d.createdAt.toISOString()
        : new Date().toISOString();
    const updatedAt =
      d.updatedAt instanceof Date ? d.updatedAt.toISOString() : createdAt;

    return {
      id: String(d._id),
      orgId: String(d.orgId),
      title: String(d.title),
      type: d.type as FeedbackSession['type'],
      status: d.status as FeedbackSession['status'],
      startAt: d.startAt instanceof Date ? d.startAt.toISOString() : null,
      endAt: d.endAt instanceof Date ? d.endAt.toISOString() : null,
      createdBy: String(d.createdBy),
      createdByName: String(d.createdByName ?? ''),
      campaignId: d.campaignId ? String(d.campaignId) : null,
      progress,
      favorite: Boolean(d.favorite),
      participantCount: progress.invited,
      topics: Array.isArray(d.topics)
        ? (d.topics as FeedbackSession['topics'])
        : [],
      goalPrompt: (d.goalPrompt as string | null) ?? null,
      wizardStep:
        (d.wizardStep as FeedbackSession['wizardStep']) ?? 'choose_type',
      entryMode: (d.entryMode as FeedbackSession['entryMode']) ?? 'blank',
      tone: (d.tone as string | null) ?? null,
      reportTemplateId: (d.reportTemplateId as string | null) ?? null,
      participantIds: Array.isArray(d.participantIds)
        ? (d.participantIds as string[])
        : [],
      assignedUserIds: Array.isArray(d.assignedUserIds)
        ? (d.assignedUserIds as string[])
        : [],
      participantTitle: (d.participantTitle as string | null) ?? null,
      participantDescription: (d.participantDescription as string | null) ?? null,
      welcomeMessage: (d.welcomeMessage as string | null) ?? null,
      anonymous: Boolean(d.anonymous),
      invitation: {
        subject: String((d.invitation as { subject?: string } | undefined)?.subject ?? ''),
        header: String((d.invitation as { header?: string } | undefined)?.header ?? ''),
        body: String((d.invitation as { body?: string } | undefined)?.body ?? ''),
      },
      engagementMetrics: Array.isArray(d.engagementMetrics)
        ? (d.engagementMetrics as string[])
        : [],
      knowledgeCollectionIds: Array.isArray(d.knowledgeCollectionIds)
        ? (d.knowledgeCollectionIds as string[])
        : [],
      blockedTopics: normalizeBlockedTopics(d.blockedTopics),
      sessionTemplateId: d.sessionTemplateId ? String(d.sessionTemplateId) : null,
      createdAt,
      updatedAt,
    };
  }
}
