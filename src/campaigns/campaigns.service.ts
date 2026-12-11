import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import type {
  Campaign as CampaignDto,
  CampaignDetail,
  CampaignListResponse,
  DraftMasterPromptResult,
  FeedbackSession,
  GenerateStep1Result,
  HealthStatus,
  LinkedSequenceStep,
  SessionTopic,
  SessionType,
} from '@pulsefeedback/shared';
import {
  Campaign,
  CampaignDocument,
  Session,
  SessionDocument,
} from '../schemas/session.schema';
import {
  SessionTemplate,
  SessionTemplateDocument,
} from '../schemas/session-template.schema';
import { AiService } from '../ai/ai.service';
import { sessionTemplateAccessFilter } from '../templates/templates.service';
import {
  buildCampaignProgress,
  sessionProgress,
  type SessionCounts,
} from './campaign-progress';
import { buildCampaignSummary } from './campaign-summary';
import { launchStatusFor, parseLaunchWindow, resolveCampaignStatus, toMs } from './campaign-status';
import { assertRecurrenceEnd, resolveRecurrenceForCreate } from './campaign-recurrence';
import {
  CreateCampaignDto,
  LaunchCampaignDto,
  UpdateCampaignDto,
} from './dto/campaign.dto';
import { DraftMasterPromptDto, DraftStepNameDto } from './dto/campaign-ai.dto';
import type { DraftStepNameResult } from '../ai/campaign-session-ai';

function trimOrNull(v: string | null | undefined): string | null {
  const t = v?.trim();
  return t ? t : null;
}

/** A linked step as stored: the shared step plus the id of the child Session it owns. */
type StoredLinkedStep = Omit<LinkedSequenceStep, 'sessionId' | 'aiDraftedAt'> & {
  sessionId: Types.ObjectId | null;
  aiDraftedAt?: Date | null;
  aiDraftClaimedAt?: Date | null;
};

/** How long AI gets to answer before Step 1 generation is treated as failed. */
const STEP1_AI_TIMEOUT_MS = 30_000;
/** A generation claim older than this is assumed dead (crashed request) and can be retaken. */
const STEP1_CLAIM_TTL_MS = 2 * 60_000;
/** Mirrors TopicDto @MaxLength(300) in the sessions module. */
const MAX_TOPIC_TITLE = 300;

export type Actor = {
  userId: string;
  orgId: string;
  name: string;
};

@Injectable()
export class CampaignsService {
  private readonly logger = new Logger(CampaignsService.name);

  constructor(
    @InjectModel(Campaign.name) private readonly campaigns: Model<CampaignDocument>,
    @InjectModel(Session.name) private readonly sessions: Model<SessionDocument>,
    @InjectModel(SessionTemplate.name)
    private readonly templates: Model<SessionTemplateDocument>,
    private readonly ai: AiService,
  ) {}

  async list(orgId: string): Promise<CampaignListResponse> {
    const docs = await this.campaigns
      .find({ orgId: new Types.ObjectId(orgId) })
      .sort({ updatedAt: -1 })
      .limit(100)
      .lean();
    // One clock reading per request: the persisted status, child sessions and DTOs all agree.
    const nowMs = Date.now();
    await this.syncLaunchedStatuses(orgId, docs, nowMs);
    // One grouped read for every listed campaign (no per-campaign queries), org-scoped.
    const childSessions = docs.length
      ? await this.sessions
          .find(
            {
              orgId: new Types.ObjectId(orgId),
              campaignId: { $in: docs.map((d) => d._id) },
            },
            { campaignId: 1, progress: 1 },
          )
          .lean()
      : [];
    const byCampaign = new Map<string, SessionCounts[]>();
    for (const s of childSessions) {
      const key = String(s.campaignId);
      const bucket = byCampaign.get(key);
      if (bucket) bucket.push(s);
      else byCampaign.set(key, [s]);
    }
    const items = docs.map((d) => ({
      ...this.toDto(d, nowMs),
      progress: buildCampaignProgress(byCampaign.get(String(d._id)) ?? []),
    }));
    return {
      items,
      columns: {
        recurring: items.filter((c) => c.type === 'recurring'),
        linked: items.filter((c) => c.type === 'linked'),
        independent: items.filter((c) => c.type === 'independent'),
      },
    };
  }

  async getOne(orgId: string, id: string): Promise<CampaignDetail> {
    // A malformed id is simply "not found" (it would otherwise surface as a 500 cast error).
    if (!Types.ObjectId.isValid(id)) throw new NotFoundException('Program not found');
    const doc = await this.campaigns
      .findOne({ _id: id, orgId: new Types.ObjectId(orgId) })
      .lean();
    if (!doc) throw new NotFoundException('Program not found');
    const nowMs = Date.now();
    await this.syncLaunchedStatuses(orgId, [doc], nowMs);
    const sessions = await this.sessions
      .find({ orgId: new Types.ObjectId(orgId), campaignId: new Types.ObjectId(id) })
      .sort({ startAt: 1, createdAt: 1 })
      .lean();
    return {
      ...this.toDto(doc, nowMs),
      progress: buildCampaignProgress(sessions),
      sessions: sessions.map((s) => this.sessionToDto(s)),
      sessionProgress: sessions.map((s) => sessionProgress(s)),
      // Same sessions, same clock reading as the DTO status above: one query feeds everything.
      summary: buildCampaignSummary(String(doc.status), sessions, nowMs),
    };
  }

  async create(actor: Actor, dto: CreateCampaignDto): Promise<CampaignDetail> {
    const title = dto.title.trim();
    if (!title) throw new BadRequestException('Title is required');
    const objective = dto.objective.trim();
    if (!objective) throw new BadRequestException('Program objective is required');
    // A draft may carry a planned window; if both bounds are given they must be coherent.
    if (dto.startAt && dto.endAt) parseLaunchWindow(dto.startAt, dto.endAt);
    if (dto.type === 'linked' && dto.linkedSequence?.some((s) => !s.title?.trim())) {
      throw new BadRequestException('Each linked step requires a title');
    }
    // The brief is what AI later uses to draft Step 1, so a linked program cannot exist without one.
    if (dto.type === 'linked' && !dto.masterPrompt?.trim()) {
      throw new BadRequestException('Master Prompt is required for a linked program');
    }
    // Recurring needs a cadence and an end date; any recurrence fields sent with other types are dropped.
    const recurrence = dto.type === 'recurring' ? resolveRecurrenceForCreate(dto) : null;

    const sessionTitles =
      dto.type === 'independent' && dto.sessionTitles
        ? dto.sessionTitles.map((t) => t.trim())
        : null;
    if (sessionTitles) {
      if (sessionTitles.some((t) => !t)) {
        throw new BadRequestException('Each session requires a name');
      }
      if (dto.sessionCount !== undefined && dto.sessionCount !== sessionTitles.length) {
        throw new BadRequestException('Session names must match the number of sessions');
      }
    }

    const sessionCount =
      dto.type === 'linked' && dto.linkedSequence?.length
        ? dto.linkedSequence.length
        : (sessionTitles?.length ??
          dto.sessionCount ??
          (dto.type === 'recurring' ? 3 : dto.type === 'linked' ? 2 : 1));
    const sessionType: SessionType = dto.sessionType ?? 'survey';
    let topics: SessionTopic[] = [];
    let goalPrompt: string | null = null;
    let tone: string | null = null;
    let templateId: Types.ObjectId | null = null;

    if (dto.sessionTemplateId) {
      const tpl = await this.templates
        .findOne({
          $and: [
            { _id: dto.sessionTemplateId, status: { $ne: 'archived' } },
            sessionTemplateAccessFilter(actor),
          ],
        })
        .lean();
      if (!tpl) throw new NotFoundException('Session template not found');
      topics = Array.isArray(tpl.topics)
        ? (tpl.topics as SessionTopic[]).map((t, i) => ({
            id: t.id || `t${i + 1}`,
            title: t.title,
            order: t.order ?? i + 1,
            ...(t.responseType ? { responseType: t.responseType } : {}),
            ...(t.options?.length ? { options: t.options } : {}),
          }))
        : [];
      goalPrompt = (tpl.goalPrompt as string | null) ?? null;
      tone = (tpl.tone as string | null) ?? null;
      templateId = tpl._id as Types.ObjectId;
    }

    const linkedSequence: StoredLinkedStep[] =
      dto.type === 'linked' && dto.linkedSequence?.length
        ? dto.linkedSequence.map((s, i) => ({
            id: s.id || `step${i + 1}`,
            title: s.title,
            order: s.order ?? i + 1,
            sessionId: null,
          }))
        : [];

    const linkedSteps: StoredLinkedStep[] =
      linkedSequence.length > 0 ? [...linkedSequence].sort((a, b) => a.order - b.order) : [];

    // Session i is created for linkedSteps[i], so pin each step to its own session id up front.
    // linkedSteps shares objects with linkedSequence, so the stored sequence carries the link too.
    const sessionIds = Array.from({ length: sessionCount }, () => new Types.ObjectId());
    linkedSteps.forEach((step, i) => {
      step.sessionId = sessionIds[i] ?? null;
    });

    const campaign = await this.campaigns.create({
      orgId: new Types.ObjectId(actor.orgId),
      title,
      type: dto.type,
      objective,
      background: trimOrNull(dto.background),
      targetAudience: trimOrNull(dto.targetAudience),
      intendedDecision: trimOrNull(dto.intendedDecision),
      status: 'draft',
      startAt: dto.startAt ? new Date(dto.startAt) : null,
      endAt: dto.endAt ? new Date(dto.endAt) : null,
      createdBy: new Types.ObjectId(actor.userId),
      createdByName: actor.name,
      cadence: recurrence?.cadence ?? null,
      recurrenceEndAt: recurrence?.recurrenceEndAt ?? null,
      recurringMode:
        dto.type === 'recurring' ? (dto.recurringMode ?? 'unlinked') : null,
      masterPrompt: dto.type === 'linked' ? (dto.masterPrompt ?? null) : null,
      linkedSequence,
      sessionTemplateId: templateId,
      sessionsCompleted: 0,
      sessionsTotal: sessionCount,
      percent: 0,
      health: 'no_schedule' as HealthStatus,
    });

    const baseStart = dto.startAt ? new Date(dto.startAt) : new Date();
    const windowMs = 14 * 24 * 60 * 60 * 1000;
    const sessionDocs = [];

    for (let i = 0; i < sessionCount; i++) {
      // Independent sessions run side by side in the same window; others are staggered.
      const slot = dto.type === 'independent' ? 0 : i;
      const startAt = new Date(baseStart.getTime() + slot * windowMs);
      const endAt = new Date(startAt.getTime() + windowMs - 24 * 60 * 60 * 1000);
      const linkedStep = linkedSteps[i];
      const label =
        sessionTitles
          ? sessionTitles[i]
          : dto.type === 'recurring'
          ? `${title} — Round ${i + 1}`
          : linkedStep
            ? `${title} — ${linkedStep.title}`
            : sessionCount > 1
              ? `${title} — Session ${i + 1}`
              : title;
      sessionDocs.push({
        _id: sessionIds[i],
        orgId: new Types.ObjectId(actor.orgId),
        title: label,
        type: sessionType,
        status: 'draft' as const,
        startAt,
        endAt,
        createdBy: new Types.ObjectId(actor.userId),
        createdByName: actor.name,
        campaignId: campaign._id,
        progress: { invited: 0, completed: 0, percent: 0, health: 'no_schedule' },
        favorite: false,
        topics: topics.length
          ? topics
          : [
              { id: 't1', title: 'Opening check-in', order: 1 },
              { id: 't2', title: 'Core feedback', order: 2 },
              { id: 't3', title: 'Next steps', order: 3 },
            ],
        goalPrompt: goalPrompt ?? `Feedback for ${title}`,
        wizardStep: 'schedule',
        entryMode: 'blank',
        tone,
        reportTemplateId: null,
        participantIds: [],
      });
    }

    // Single-node Mongo has no transactions: undo the parent and any children on failure.
    try {
      if (sessionDocs.length) {
        await this.sessions.insertMany(sessionDocs);
      }
      await this.recomputeRollup(actor.orgId, String(campaign._id));
    } catch (err) {
      await this.rollbackCreate(actor.orgId, campaign._id);
      throw err;
    }
    return this.getOne(actor.orgId, String(campaign._id));
  }

  private async rollbackCreate(orgId: string, campaignId: Types.ObjectId): Promise<void> {
    const org = new Types.ObjectId(orgId);
    try {
      await this.sessions.deleteMany({ orgId: org, campaignId });
      await this.campaigns.deleteOne({ _id: campaignId, orgId: org });
    } catch (cleanupErr) {
      this.logger.error(
        `Failed to roll back program ${String(campaignId)}: ${String(cleanupErr)}`,
      );
    }
  }

  async update(
    orgId: string,
    id: string,
    dto: UpdateCampaignDto,
  ): Promise<CampaignDetail> {
    const updates: Record<string, unknown> = {};

    // The brief, the step list and the launch window all depend on what the campaign already is.
    const needsExisting =
      dto.masterPrompt !== undefined ||
      dto.linkedSequence !== undefined ||
      dto.startAt !== undefined ||
      dto.endAt !== undefined ||
      dto.cadence !== undefined ||
      dto.recurrenceEndAt !== undefined ||
      dto.status !== undefined;
    const existing = needsExisting
      ? await this.campaigns.findOne({ _id: id, orgId: new Types.ObjectId(orgId) }).lean()
      : null;
    if (needsExisting && !existing) {
      throw new NotFoundException('Program not found');
    }

    if (dto.title !== undefined) updates.title = dto.title.trim() || 'Untitled program';
    if (dto.cadence !== undefined || dto.recurrenceEndAt !== undefined) {
      if (existing?.type !== 'recurring') {
        if (dto.cadence != null || dto.recurrenceEndAt != null) {
          throw new BadRequestException(
            'Cadence and recurrence end date only apply to recurring programs',
          );
        }
      } else if (dto.cadence === null) {
        throw new BadRequestException('Cadence is required for a recurring program');
      } else if (dto.recurrenceEndAt === null) {
        throw new BadRequestException('Recurrence end date is required for a recurring program');
      }
    }
    if (dto.cadence !== undefined) updates.cadence = dto.cadence;
    if (dto.recurrenceEndAt !== undefined) {
      updates.recurrenceEndAt = dto.recurrenceEndAt ? new Date(dto.recurrenceEndAt) : null;
    }
    if (dto.recurringMode !== undefined) updates.recurringMode = dto.recurringMode;
    if (dto.masterPrompt !== undefined) {
      if (existing?.type !== 'linked') {
        throw new BadRequestException('Master Prompt only applies to linked programs');
      }
      if (!dto.masterPrompt?.trim()) {
        throw new BadRequestException('Master Prompt is required for a linked program');
      }
      updates.masterPrompt = dto.masterPrompt;
    }
    if (dto.linkedSequence !== undefined) {
      // Clients never send sessionId, so carry the server-owned step→session link over by step id.
      const prior = new Map<string, StoredLinkedStep>(
        ((existing?.linkedSequence ?? []) as StoredLinkedStep[]).map((s) => [s.id, s]),
      );
      updates.linkedSequence = dto.linkedSequence.map((s, i) => {
        const stepId = s.id || `step${i + 1}`;
        const was = prior.get(stepId);
        return {
          id: stepId,
          title: s.title,
          order: s.order ?? i + 1,
          sessionId: was?.sessionId ?? null,
          aiDraftedAt: was?.aiDraftedAt ?? null,
          aiDraftClaimedAt: was?.aiDraftClaimedAt ?? null,
        };
      });
    }
    if (dto.startAt !== undefined) updates.startAt = dto.startAt ? new Date(dto.startAt) : null;
    if (dto.endAt !== undefined) updates.endAt = dto.endAt ? new Date(dto.endAt) : null;
    if (dto.status !== undefined) updates.status = dto.status;

    // The window as it will be stored, so a PATCH can never leave start >= end behind.
    const nextStart = dto.startAt !== undefined ? dto.startAt : (existing?.startAt ?? null);
    const nextEnd = dto.endAt !== undefined ? dto.endAt : (existing?.endAt ?? null);
    if (nextStart && nextEnd) parseLaunchWindow(nextStart, nextEnd);

    // A recurrence end must stay coherent with the window. A newly sent end must also be in the
    // future; a stored end that merely sits next to a moved window is checked against the window only.
    if (existing?.type === 'recurring') {
      const nextRecurrenceEnd =
        dto.recurrenceEndAt !== undefined ? dto.recurrenceEndAt : (existing.recurrenceEndAt ?? null);
      if (
        nextRecurrenceEnd &&
        (dto.recurrenceEndAt !== undefined || dto.startAt !== undefined || dto.endAt !== undefined)
      ) {
        assertRecurrenceEnd(
          nextRecurrenceEnd,
          { startAt: nextStart, endAt: nextEnd },
          dto.recurrenceEndAt !== undefined ? Date.now() : null,
        );
      }
    }

    // scheduled/ongoing are launch outcomes. Writing one by hand must still agree with the window
    // (backend clock decides which), otherwise a bare "ongoing" would open a campaign with no dates.
    if (dto.status === 'scheduled' || dto.status === 'ongoing') {
      if (!nextStart || !nextEnd) {
        throw new BadRequestException(
          'A start and end date/time are required to schedule or start a program (use launch)',
        );
      }
      const { startMs, endMs } = parseLaunchWindow(nextStart, nextEnd);
      updates.status = launchStatusFor(startMs, endMs);
    }
    if (dto.sessionTemplateId !== undefined) {
      updates.sessionTemplateId = dto.sessionTemplateId
        ? new Types.ObjectId(dto.sessionTemplateId)
        : null;
    }

    const doc = await this.campaigns
      .findOneAndUpdate(
        { _id: id, orgId: new Types.ObjectId(orgId) },
        { $set: updates },
        { new: true },
      )
      .lean();
    if (!doc) throw new NotFoundException('Program not found');
    return this.getOne(orgId, id);
  }

  async launch(
    orgId: string,
    id: string,
    dto: LaunchCampaignDto,
  ): Promise<CampaignDetail> {
    const detail = await this.getOne(orgId, id);
    if (!detail.title?.trim()) {
      throw new BadRequestException('Title is required before launch');
    }
    if (detail.sessionsTotal < 1) {
      throw new BadRequestException('Program has no sessions to launch');
    }

    const startAt = dto.startAt ?? detail.startAt ?? new Date().toISOString();
    const endAt =
      dto.endAt ??
      detail.endAt ??
      new Date(Date.now() + detail.sessionsTotal * 14 * 24 * 60 * 60 * 1000).toISOString();

    const { startMs, endMs } = parseLaunchWindow(startAt, endAt);
    // Backend clock is the only authority; the browser clock is never consulted.
    const nowMs = Date.now();
    if (dto.endAt && endMs <= nowMs) {
      throw new BadRequestException('End date/time must be in the future');
    }
    // Future start → scheduled; start reached (or past) and not yet ended → ongoing;
    // a window that has already ended (only possible from a stored endAt) → completed.
    const launchStatus = launchStatusFor(startMs, endMs, nowMs);

    await this.campaigns.updateOne(
      { _id: id, orgId: new Types.ObjectId(orgId) },
      {
        $set: {
          status: launchStatus,
          startAt: new Date(startAt),
          endAt: new Date(endAt),
          health: 'on_track',
        },
      },
    );

    const childSessions = await this.sessions
      .find({ orgId: new Types.ObjectId(orgId), campaignId: new Types.ObjectId(id) })
      .sort({ startAt: 1, createdAt: 1 });

    const base = new Date(startAt).getTime();
    const windowMs = 14 * 24 * 60 * 60 * 1000;
    for (let i = 0; i < childSessions.length; i++) {
      const s = childSessions[i];
      // Independent sessions run side by side, so each takes the first slot.
      const slot = detail.type === 'independent' ? 0 : i;
      const sStart = new Date(base + slot * windowMs);
      const sEnd = new Date(sStart.getTime() + windowMs - 24 * 60 * 60 * 1000);
      s.status =
        launchStatus === 'completed'
          ? 'completed'
          : slot === 0 && launchStatus === 'ongoing'
            ? 'ongoing'
            : 'scheduled';
      s.startAt = sStart;
      s.endAt = sEnd;
      s.progress = {
        ...s.progress,
        health: slot === 0 ? 'on_track' : 'no_schedule',
      };
      await s.save();
    }

    await this.recomputeRollup(orgId, id);
    return this.getOne(orgId, id);
  }

  /**
   * Soft-activation for campaigns (no scheduler/worker): when a read finds a launched campaign
   * whose stored status no longer matches its window, persist the effective status, and flip its
   * child sessions that are due from scheduled to ongoing (same rule as
   * SessionsService.softActivateIfDue / ResponsesService.listAssignments). Org-scoped and
   * best-effort: the DTO status is always resolved from the window, so a failed write only
   * delays persistence and can never surface a wrong status.
   */
  private async syncLaunchedStatuses(
    orgId: string,
    docs: Array<Record<string, unknown>>,
    nowMs: number,
  ): Promise<void> {
    const org = new Types.ObjectId(orgId);
    const launched = docs.filter((d) => d.status === 'scheduled' || d.status === 'ongoing');
    if (launched.length === 0) return;
    try {
      const writes: Array<Promise<unknown>> = [];
      for (const d of launched) {
        const stored = d.status as string;
        const effective = resolveCampaignStatus(stored, toMs(d.startAt as Date), toMs(d.endAt as Date), nowMs);
        if (effective === stored) continue;
        // Matching on the stored status keeps this from clobbering a concurrent launch/edit.
        writes.push(
          this.campaigns.updateOne(
            { _id: d._id, orgId: org, status: stored },
            { $set: { status: effective } },
          ),
        );
      }
      await Promise.all(writes);
      await this.sessions.updateMany(
        {
          orgId: org,
          campaignId: { $in: launched.map((d) => d._id) },
          status: 'scheduled',
          startAt: { $lte: new Date(nowMs) },
        },
        { $set: { status: 'ongoing' } },
      );
    } catch (err) {
      this.logger.warn(`Could not persist campaign status for org ${orgId}: ${String(err)}`);
    }
  }

  /**
   * Writes a Master Prompt from a plain-language description. The program does not exist yet, so
   * everything travels in the request; org and role come only from the caller's JWT.
   */

  draftMasterPrompt(
    actor: { orgId: string; roleId?: string | null },
    dto: DraftMasterPromptDto,
  ): Promise<DraftMasterPromptResult> {
    return this.ai.draftMasterPrompt(dto, actor.orgId, actor.roleId ?? null);
  }

  /** Proposes a Step 1 session name from the Master Prompt / objective. Same org scoping as above. */
  draftStepName(
    actor: { orgId: string; roleId?: string | null },
    dto: DraftStepNameDto,
  ): Promise<DraftStepNameResult> {
    return this.ai.draftStepName(dto, actor.orgId, actor.roleId ?? null);
  }

  /**
   * Drafts Step 1 of a linked program from its Master Prompt using the existing
   * `session-topics` AI, and saves the result into the Step 1 child Session that
   * was created with the program. Only Step 1 is touched; later steps are never drafted.
   *
   * Safe to call repeatedly: once drafted it returns the saved draft without calling AI,
   * and an atomic claim stops two concurrent requests from generating at once.
   */
  async generateStep1(
    actor: { orgId: string; roleId?: string | null },
    id: string,
  ): Promise<GenerateStep1Result> {
    const orgId = new Types.ObjectId(actor.orgId);
    const campaign = await this.campaigns.findOne({ _id: id, orgId }).lean();
    if (!campaign) throw new NotFoundException('Program not found');
    if (campaign.type !== 'linked') {
      throw new BadRequestException('Only linked programs can draft Step 1 with AI');
    }
    const brief = campaign.masterPrompt ?? '';
    if (!brief.trim()) throw new BadRequestException('Master Prompt is required to draft Step 1');

    const steps = (campaign.linkedSequence ?? []) as StoredLinkedStep[];
    if (steps.length === 0) throw new BadRequestException('This program has no steps');
    const step1 = steps.reduce((a, b) => (b.order < a.order ? b : a));
    if (!step1.sessionId) {
      throw new ConflictException(
        'Step 1 is not linked to a session (this program predates AI drafting)',
      );
    }

    const childFilter = { _id: step1.sessionId, orgId, campaignId: campaign._id };
    const session = await this.sessions.findOne(childFilter).lean();
    if (!session) throw new NotFoundException('Step 1 session not found');

    if (step1.aiDraftedAt) {
      return this.step1Result(actor.orgId, id, session, false);
    }
    if (session.status !== 'draft') {
      throw new ConflictException('Step 1 session is no longer a draft');
    }

    // Claim Step 1 atomically so two requests can't both call AI and both write.
    const now = new Date();
    const claim = await this.campaigns.updateOne(
      {
        _id: campaign._id,
        orgId,
        linkedSequence: {
          $elemMatch: {
            id: step1.id,
            aiDraftedAt: null,
            $or: [
              { aiDraftClaimedAt: null },
              { aiDraftClaimedAt: { $lt: new Date(now.getTime() - STEP1_CLAIM_TTL_MS) } },
            ],
          },
        },
      },
      { $set: { 'linkedSequence.$[s].aiDraftClaimedAt': now } },
      { arrayFilters: [{ 's.id': step1.id }] },
    );
    if (claim.matchedCount === 0) {
      // Lost the race: either someone just finished (return their draft) or is still working.
      const latest = await this.campaigns.findOne({ _id: campaign._id, orgId }).lean();
      const done = (latest?.linkedSequence as StoredLinkedStep[] | undefined)?.find(
        (s) => s.id === step1.id,
      )?.aiDraftedAt;
      if (done) {
        const fresh = await this.sessions.findOne(childFilter).lean();
        if (fresh) return this.step1Result(actor.orgId, id, fresh, false);
      }
      throw new ConflictException('Step 1 is already being drafted. Try again in a moment.');
    }

    try {
      const result = await this.ai.generateTopics(
        {
          goalPrompt: brief,
          type: session.type,
          tone: session.tone ?? null,
          title: session.title,
          knowledgeCollectionIds: session.knowledgeCollectionIds?.length
            ? session.knowledgeCollectionIds
            : undefined,
        },
        actor.orgId,
        actor.roleId ?? null,
        { timeoutMs: STEP1_AI_TIMEOUT_MS },
      );
      // 'heuristic' is the canned, non-AI fallback (no key, timeout, error, blocked input).
      // It must never be saved as if AI had drafted it.
      if (result.source !== 'openai') {
        throw new Error(`AI unavailable (source=${result.source})`);
      }
      const topics = this.validateTopics(result.topics);

      const saved = await this.sessions
        .findOneAndUpdate(
          { ...childFilter, status: 'draft' },
          {
            $set: {
              topics,
              goalPrompt: brief,
              wizardStep: 'verify',
              entryMode: 'goal_first',
            },
          },
          { new: true },
        )
        .lean();
      if (!saved) throw new Error('Step 1 session could not be updated');

      await this.campaigns.updateOne(
        { _id: campaign._id, orgId },
        {
          $set: {
            'linkedSequence.$[s].aiDraftedAt': new Date(),
            'linkedSequence.$[s].aiDraftClaimedAt': null,
          },
        },
        { arrayFilters: [{ 's.id': step1.id }] },
      );
      return this.step1Result(actor.orgId, id, saved, true);
    } catch (err) {
      await this.releaseStep1Claim(campaign._id, orgId, step1.id);
      this.logger.warn(
        `Step 1 draft failed for program ${id}: ${err instanceof Error ? err.message : String(err)}`,
      );
      throw new ServiceUnavailableException(
        'AI could not draft Step 1. Your Master Prompt is saved — please try again.',
      );
    }
  }

  private async releaseStep1Claim(
    campaignId: Types.ObjectId,
    orgId: Types.ObjectId,
    stepId: string,
  ): Promise<void> {
    try {
      await this.campaigns.updateOne(
        { _id: campaignId, orgId },
        { $set: { 'linkedSequence.$[s].aiDraftClaimedAt': null } },
        { arrayFilters: [{ 's.id': stepId }] },
      );
    } catch (err) {
      this.logger.error(`Failed to release Step 1 claim for ${String(campaignId)}: ${String(err)}`);
    }
  }

  /** Normalises AI topics into the Session topic shape, rejecting anything unusable. */
  private validateTopics(raw: SessionTopic[]): SessionTopic[] {
    if (!Array.isArray(raw)) throw new Error('AI returned no topics');
    const topics = raw
      .filter((t) => t && typeof t.title === 'string' && t.title.trim())
      .map((t, i) => ({
        id: t.id && typeof t.id === 'string' ? t.id : `t${i + 1}`,
        title: t.title.trim().slice(0, MAX_TOPIC_TITLE),
        order: i + 1,
      }));
    if (topics.length === 0) throw new Error('AI returned no usable topics');
    return topics;
  }

  private async step1Result(
    orgId: string,
    campaignId: string,
    session: Record<string, unknown>,
    generated: boolean,
  ): Promise<GenerateStep1Result> {
    return {
      generated,
      session: this.sessionToDto(session),
      campaign: await this.getOne(orgId, campaignId),
    };
  }

  async recomputeRollup(orgId: string, campaignId: string): Promise<void> {
    const sessions = await this.sessions
      .find({
        orgId: new Types.ObjectId(orgId),
        campaignId: new Types.ObjectId(campaignId),
      })
      .lean();

    const sessionsTotal = sessions.length;
    const sessionsCompleted = sessions.filter((s) => s.status === 'completed').length;
    const percent =
      sessionsTotal === 0 ? 0 : Math.round((sessionsCompleted / sessionsTotal) * 100);

    let health: HealthStatus = 'no_schedule';
    if (sessionsTotal === 0) health = 'no_schedule';
    else if (sessionsCompleted === sessionsTotal) health = 'done';
    else if (sessions.some((s) => s.progress?.health === 'behind')) health = 'behind';
    else if (sessions.some((s) => s.status === 'ongoing' || s.status === 'scheduled')) {
      health = 'on_track';
    }

    await this.campaigns.updateOne(
      { _id: campaignId, orgId: new Types.ObjectId(orgId) },
      { $set: { sessionsTotal, sessionsCompleted, percent, health } },
    );
  }

  private toDto(d: Record<string, unknown>, nowMs: number = Date.now()): CampaignDto {
    const createdAt =
      d.createdAt instanceof Date ? d.createdAt.toISOString() : new Date().toISOString();
    const updatedAt = d.updatedAt instanceof Date ? d.updatedAt.toISOString() : createdAt;
    return {
      id: String(d._id),
      orgId: String(d.orgId),
      title: String(d.title),
      type: d.type as CampaignDto['type'],
      objective: (d.objective as string | null) ?? null,
      background: (d.background as string | null) ?? null,
      targetAudience: (d.targetAudience as string | null) ?? null,
      intendedDecision: (d.intendedDecision as string | null) ?? null,
      // Effective status: a stale stored "scheduled" never shows once the start time has passed.
      status: resolveCampaignStatus(
        d.status as CampaignDto['status'],
        d.startAt as Date | null,
        d.endAt as Date | null,
        nowMs,
      ),
      startAt: d.startAt instanceof Date ? d.startAt.toISOString() : null,
      endAt: d.endAt instanceof Date ? d.endAt.toISOString() : null,
      createdBy: String(d.createdBy),
      createdByName: String(d.createdByName ?? ''),
      cadence: (d.cadence as string | null) ?? null,
      recurrenceEndAt: d.recurrenceEndAt instanceof Date ? d.recurrenceEndAt.toISOString() : null,
      recurringMode: (d.recurringMode as CampaignDto['recurringMode']) ?? null,
      masterPrompt: (d.masterPrompt as string | null) ?? null,
      linkedSequence: Array.isArray(d.linkedSequence)
        ? (d.linkedSequence as Array<Record<string, unknown>>).map((s) => ({
            id: String(s.id),
            title: String(s.title),
            order: Number(s.order ?? 0),
            sessionId: s.sessionId ? (s.sessionId as Types.ObjectId).toString() : null,
            aiDraftedAt: s.aiDraftedAt instanceof Date ? s.aiDraftedAt.toISOString() : null,
          }))
        : [],
      sessionTemplateId: d.sessionTemplateId ? String(d.sessionTemplateId) : null,
      sessionsCompleted: Number(d.sessionsCompleted ?? 0),
      sessionsTotal: Number(d.sessionsTotal ?? 0),
      percent: Number(d.percent ?? 0),
      health: (d.health as HealthStatus) ?? 'no_schedule',
      createdAt,
      updatedAt,
    };
  }

  private sessionToDto(d: Record<string, unknown>): FeedbackSession {
    const progress = (d.progress as FeedbackSession['progress']) ?? {
      invited: 0,
      completed: 0,
      percent: 0,
      health: 'no_schedule' as const,
    };
    const createdAt =
      d.createdAt instanceof Date ? d.createdAt.toISOString() : new Date().toISOString();
    const updatedAt = d.updatedAt instanceof Date ? d.updatedAt.toISOString() : createdAt;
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
      topics: Array.isArray(d.topics) ? (d.topics as FeedbackSession['topics']) : [],
      goalPrompt: (d.goalPrompt as string | null) ?? null,
      wizardStep: (d.wizardStep as FeedbackSession['wizardStep']) ?? 'choose_type',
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
      blockedTopics: Array.isArray(d.blockedTopics) ? (d.blockedTopics as string[]) : [],
      createdAt,
      updatedAt,
    };
  }
}
