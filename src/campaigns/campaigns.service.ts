import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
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
import { isDbId } from '../prisma/id.util';
import { PrismaService } from '../prisma/prisma.service';
import { sessionToFeedbackSession } from '../prisma/session-map.util';
import {
  canClaimStep1Draft,
  findFirstLinkedStep,
  linkedSequenceJson,
  parseLinkedSequence,
  patchLinkedStep,
  stepDraftedAtIso,
  type StoredLinkedStep,
} from '../prisma/campaign-linked.util';
import { AiService } from '../ai/ai.service';
import { sessionTemplateAccessWhere } from '../templates/templates.service';
import {
  buildCampaignProgress,
  sessionProgress,
  type SessionCounts,
} from './campaign-progress';
import { buildCampaignSummary, type SummarySession } from './campaign-summary';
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
    private readonly prisma: PrismaService,
    private readonly ai: AiService,
  ) {}

  async list(orgId: string): Promise<CampaignListResponse> {
    const docs = await this.prisma.campaign.findMany({
      where: { orgId },
      orderBy: { updatedAt: 'desc' },
      take: 100,
    });
    const nowMs = Date.now();
    await this.syncLaunchedStatuses(orgId, docs, nowMs);
    const campaignIds = docs.map((d) => d.id);
    const childSessions = campaignIds.length
      ? await this.prisma.session.findMany({
          where: { orgId, campaignId: { in: campaignIds } },
          select: { id: true, campaignId: true, progress: true },
        })
      : [];
    const byCampaign = new Map<string, SessionCounts[]>();
    for (const s of childSessions) {
      if (!s.campaignId) continue;
      const row: SessionCounts = {
        _id: s.id,
        progress: s.progress as SessionCounts['progress'],
      };
      const bucket = byCampaign.get(s.campaignId);
      if (bucket) bucket.push(row);
      else byCampaign.set(s.campaignId, [row]);
    }
    const items = docs.map((d) => ({
      ...this.toDto(d, nowMs),
      progress: buildCampaignProgress(byCampaign.get(d.id) ?? []),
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
    if (!isDbId(id)) throw new NotFoundException('Program not found');
    const doc = await this.prisma.campaign.findFirst({ where: { id, orgId } });
    if (!doc) throw new NotFoundException('Program not found');
    const nowMs = Date.now();
    await this.syncLaunchedStatuses(orgId, [doc], nowMs);
    const sessions = await this.prisma.session.findMany({
      where: { orgId, campaignId: id },
      orderBy: [{ startAt: 'asc' }, { createdAt: 'asc' }],
    });
    const counts: SessionCounts[] = sessions.map((s) => ({
      _id: s.id,
      progress: s.progress as SessionCounts['progress'],
    }));
    return {
      ...this.toDto(doc, nowMs),
      progress: buildCampaignProgress(counts),
      sessions: sessions.map((s) => sessionToFeedbackSession(s)),
      sessionProgress: counts.map((s) => sessionProgress(s)),
      summary: buildCampaignSummary(
        String(doc.status),
        sessions.map((s) => ({
          _id: s.id,
          status: s.status,
          type: s.type,
          endAt: s.endAt,
          progress: s.progress as SummarySession['progress'],
        })),
        nowMs,
      ),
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
    let templateId: string | null = null;

    if (dto.sessionTemplateId) {
      const tpl = await this.prisma.sessionTemplate.findFirst({
        where: {
          AND: [
            { id: dto.sessionTemplateId, status: { not: 'archived' } },
            sessionTemplateAccessWhere(actor),
          ],
        },
      });
      if (!tpl) throw new NotFoundException('Session template not found');
      topics = Array.isArray(tpl.topics)
        ? (tpl.topics as unknown as SessionTopic[]).map((t, i) => ({
            id: t.id || `t${i + 1}`,
            title: t.title,
            order: t.order ?? i + 1,
            ...(t.responseType ? { responseType: t.responseType } : {}),
            ...(t.options?.length ? { options: t.options } : {}),
          }))
        : [];
      goalPrompt = tpl.goalPrompt ?? null;
      tone = tpl.tone ?? null;
      templateId = tpl.id;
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
    const baseStart = dto.startAt ? new Date(dto.startAt) : new Date();
    const windowMs = 14 * 24 * 60 * 60 * 1000;
    const defaultTopics =
      topics.length > 0
        ? topics
        : [
            { id: 't1', title: 'Opening check-in', order: 1 },
            { id: 't2', title: 'Core feedback', order: 2 },
            { id: 't3', title: 'Next steps', order: 3 },
          ];
    const defaultProgress = {
      invited: 0,
      completed: 0,
      percent: 0,
      health: 'no_schedule',
    };

    let campaignId = '';
    try {
      campaignId = await this.prisma.$transaction(async (tx) => {
        const campaign = await tx.campaign.create({
          data: {
            orgId: actor.orgId,
            title,
            type: dto.type,
            objective,
            background: trimOrNull(dto.background),
            targetAudience: trimOrNull(dto.targetAudience),
            intendedDecision: trimOrNull(dto.intendedDecision),
            status: 'draft',
            startAt: dto.startAt ? new Date(dto.startAt) : null,
            endAt: dto.endAt ? new Date(dto.endAt) : null,
            createdBy: actor.userId,
            createdByName: actor.name,
            cadence: recurrence?.cadence ?? null,
            recurrenceEndAt: recurrence?.recurrenceEndAt ?? null,
            recurringMode:
              dto.type === 'recurring' ? (dto.recurringMode ?? 'unlinked') : null,
            masterPrompt: dto.type === 'linked' ? (dto.masterPrompt ?? null) : null,
            linkedSequence: linkedSequenceJson(linkedSteps),
            sessionTemplateId: templateId,
            sessionsCompleted: 0,
            sessionsTotal: sessionCount,
            percent: 0,
            health: 'no_schedule',
          },
        });

        for (let i = 0; i < sessionCount; i++) {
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
          const sess = await tx.session.create({
            data: {
              orgId: actor.orgId,
              title: label,
              type: sessionType,
              status: 'draft',
              startAt,
              endAt,
              createdBy: actor.userId,
              createdByName: actor.name,
              campaignId: campaign.id,
              progress: defaultProgress as unknown as Prisma.InputJsonValue,
              topics: defaultTopics as unknown as Prisma.InputJsonValue,
              goalPrompt: goalPrompt ?? `Feedback for ${title}`,
              wizardStep: 'schedule',
              entryMode: 'blank',
              tone,
            },
          });
          if (linkedStep) linkedStep.sessionId = sess.id;
        }

        if (linkedSteps.length) {
          await tx.campaign.update({
            where: { id: campaign.id },
            data: { linkedSequence: linkedSequenceJson(linkedSteps) },
          });
        }
        return campaign.id;
      });
      await this.recomputeRollup(actor.orgId, campaignId);
    } catch (err) {
      if (campaignId) await this.rollbackCreate(actor.orgId, campaignId);
      throw err;
    }
    return this.getOne(actor.orgId, campaignId);
  }

  private async rollbackCreate(orgId: string, campaignId: string): Promise<void> {
    try {
      await this.prisma.session.deleteMany({ where: { orgId, campaignId } });
      await this.prisma.campaign.deleteMany({ where: { id: campaignId, orgId } });
    } catch (cleanupErr) {
      this.logger.error(
        `Failed to roll back program ${campaignId}: ${String(cleanupErr)}`,
      );
    }
  }

  async update(
    orgId: string,
    id: string,
    dto: UpdateCampaignDto,
  ): Promise<CampaignDetail> {
    const updates: Prisma.CampaignUpdateInput = {};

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
      ? await this.prisma.campaign.findFirst({ where: { id, orgId } })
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
        parseLinkedSequence(existing?.linkedSequence).map((s) => [s.id, s]),
      );
      const nextSequence = dto.linkedSequence.map((s, i) => {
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
      updates.linkedSequence = linkedSequenceJson(nextSequence);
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
        ? dto.sessionTemplateId
        : null;
    }

    const updated = await this.prisma.campaign.updateMany({
      where: { id, orgId },
      data: updates,
    });
    if (updated.count === 0) throw new NotFoundException('Program not found');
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

    await this.prisma.campaign.updateMany({
      where: { id, orgId },
      data: {
        status: launchStatus,
        startAt: new Date(startAt),
        endAt: new Date(endAt),
        health: 'on_track',
      },
    });

    const childSessions = await this.prisma.session.findMany({
      where: { orgId, campaignId: id },
      orderBy: [{ startAt: 'asc' }, { createdAt: 'asc' }],
    });

    const base = new Date(startAt).getTime();
    const windowMs = 14 * 24 * 60 * 60 * 1000;
    for (let i = 0; i < childSessions.length; i++) {
      const s = childSessions[i];
      const slot = detail.type === 'independent' ? 0 : i;
      const sStart = new Date(base + slot * windowMs);
      const sEnd = new Date(sStart.getTime() + windowMs - 24 * 60 * 60 * 1000);
      const status =
        launchStatus === 'completed'
          ? 'completed'
          : slot === 0 && launchStatus === 'ongoing'
            ? 'ongoing'
            : 'scheduled';
      const progress = {
        ...(typeof s.progress === 'object' && s.progress !== null && !Array.isArray(s.progress)
          ? (s.progress as Record<string, unknown>)
          : {}),
        health: slot === 0 ? 'on_track' : 'no_schedule',
      };
      await this.prisma.session.update({
        where: { id: s.id },
        data: {
          status,
          startAt: sStart,
          endAt: sEnd,
          progress: progress as unknown as Prisma.InputJsonValue,
        },
      });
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
    docs: Array<{ id: string; status: string; startAt: Date | null; endAt: Date | null }>,
    nowMs: number,
  ): Promise<void> {
    const launched = docs.filter((d) => d.status === 'scheduled' || d.status === 'ongoing');
    if (launched.length === 0) return;
    try {
      const writes: Array<Promise<unknown>> = [];
      for (const d of launched) {
        const stored = d.status;
        const effective = resolveCampaignStatus(
          stored,
          toMs(d.startAt),
          toMs(d.endAt),
          nowMs,
        );
        if (effective === stored) continue;
        writes.push(
          this.prisma.campaign.updateMany({
            where: { id: d.id, orgId, status: stored },
            data: { status: effective },
          }),
        );
      }
      await Promise.all(writes);
      await this.prisma.session.updateMany({
        where: {
          orgId,
          campaignId: { in: launched.map((d) => d.id) },
          status: 'scheduled',
          startAt: { lte: new Date(nowMs) },
        },
        data: { status: 'ongoing' },
      });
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
    const orgId = actor.orgId;
    const campaign = await this.prisma.campaign.findFirst({ where: { id, orgId } });
    if (!campaign) throw new NotFoundException('Program not found');
    if (campaign.type !== 'linked') {
      throw new BadRequestException('Only linked programs can draft Step 1 with AI');
    }
    const brief = campaign.masterPrompt ?? '';
    if (!brief.trim()) throw new BadRequestException('Master Prompt is required to draft Step 1');

    const steps = parseLinkedSequence(campaign.linkedSequence);
    if (steps.length === 0) throw new BadRequestException('This program has no steps');
    const step1 = findFirstLinkedStep(steps);
    if (!step1?.sessionId) {
      throw new ConflictException(
        'Step 1 is not linked to a session (this program predates AI drafting)',
      );
    }

    const session = await this.prisma.session.findFirst({
      where: { id: step1.sessionId, orgId, campaignId: campaign.id },
    });
    if (!session) throw new NotFoundException('Step 1 session not found');

    if (step1.aiDraftedAt) {
      return this.step1Result(actor.orgId, id, session, false);
    }
    if (session.status !== 'draft') {
      throw new ConflictException('Step 1 session is no longer a draft');
    }

    const nowMs = Date.now();
    const claimed = await this.tryClaimStep1(campaign.id, orgId, step1.id, nowMs);
    if (!claimed) {
      const latest = await this.prisma.campaign.findFirst({ where: { id: campaign.id, orgId } });
      const done = parseLinkedSequence(latest?.linkedSequence).find((s) => s.id === step1.id)
        ?.aiDraftedAt;
      if (done) {
        const fresh = await this.prisma.session.findFirst({
          where: { id: step1.sessionId, orgId, campaignId: campaign.id },
        });
        if (fresh) return this.step1Result(actor.orgId, id, fresh, false);
      }
      throw new ConflictException('Step 1 is already being drafted. Try again in a moment.');
    }

    try {
      const result = await this.ai.generateTopics(
        {
          goalPrompt: brief,
          type: session.type as SessionType,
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
      if (result.source !== 'openai') {
        throw new Error(`AI unavailable (source=${result.source})`);
      }
      const topics = this.validateTopics(result.topics);

      const saved = await this.prisma.session.update({
        where: { id: session.id },
        data: {
          topics: topics as unknown as Prisma.InputJsonValue,
          goalPrompt: brief,
          wizardStep: 'verify',
          entryMode: 'goal_first',
          status: 'draft',
        },
      });

      await this.patchLinkedSequenceStep(campaign.id, orgId, step1.id, {
        aiDraftedAt: new Date(nowMs).toISOString(),
        aiDraftClaimedAt: null,
      });
      return this.step1Result(actor.orgId, id, saved, true);
    } catch (err) {
      await this.releaseStep1Claim(campaign.id, orgId, step1.id);
      this.logger.warn(
        `Step 1 draft failed for program ${id}: ${err instanceof Error ? err.message : String(err)}`,
      );
      throw new ServiceUnavailableException(
        'AI could not draft Step 1. Your Master Prompt is saved — please try again.',
      );
    }
  }

  private async tryClaimStep1(
    campaignId: string,
    orgId: string,
    stepId: string,
    nowMs: number,
  ): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const row = await tx.campaign.findFirst({ where: { id: campaignId, orgId } });
      if (!row) return false;
      const steps = parseLinkedSequence(row.linkedSequence);
      const step = steps.find((s) => s.id === stepId);
      if (!step || !canClaimStep1Draft(step, nowMs, STEP1_CLAIM_TTL_MS)) return false;
      const next = patchLinkedStep(steps, stepId, {
        aiDraftClaimedAt: new Date(nowMs).toISOString(),
      });
      await tx.campaign.update({
        where: { id: campaignId },
        data: { linkedSequence: linkedSequenceJson(next) },
      });
      return true;
    });
  }

  private async patchLinkedSequenceStep(
    campaignId: string,
    orgId: string,
    stepId: string,
    patch: Partial<StoredLinkedStep>,
  ): Promise<void> {
    const row = await this.prisma.campaign.findFirst({ where: { id: campaignId, orgId } });
    if (!row) return;
    const next = patchLinkedStep(parseLinkedSequence(row.linkedSequence), stepId, patch);
    await this.prisma.campaign.update({
      where: { id: campaignId },
      data: { linkedSequence: linkedSequenceJson(next) },
    });
  }

  private async releaseStep1Claim(
    campaignId: string,
    orgId: string,
    stepId: string,
  ): Promise<void> {
    try {
      await this.patchLinkedSequenceStep(campaignId, orgId, stepId, {
        aiDraftClaimedAt: null,
      });
    } catch (err) {
      this.logger.error(`Failed to release Step 1 claim for ${campaignId}: ${String(err)}`);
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
    session: Parameters<typeof sessionToFeedbackSession>[0],
    generated: boolean,
  ): Promise<GenerateStep1Result> {
    return {
      generated,
      session: sessionToFeedbackSession(session),
      campaign: await this.getOne(orgId, campaignId),
    };
  }

  async recomputeRollup(orgId: string, campaignId: string): Promise<void> {
    const sessions = await this.prisma.session.findMany({
      where: { orgId, campaignId },
    });

    const sessionsTotal = sessions.length;
    const sessionsCompleted = sessions.filter((s) => s.status === 'completed').length;
    const percent =
      sessionsTotal === 0 ? 0 : Math.round((sessionsCompleted / sessionsTotal) * 100);

    let health: HealthStatus = 'no_schedule';
    if (sessionsTotal === 0) health = 'no_schedule';
    else if (sessionsCompleted === sessionsTotal) health = 'done';
    else if (
      sessions.some((s) => {
        const p = s.progress as { health?: string } | null;
        return p?.health === 'behind';
      })
    ) {
      health = 'behind';
    } else if (sessions.some((s) => s.status === 'ongoing' || s.status === 'scheduled')) {
      health = 'on_track';
    }

    await this.prisma.campaign.updateMany({
      where: { id: campaignId, orgId },
      data: { sessionsTotal, sessionsCompleted, percent, health },
    });
  }

  private toDto(
    d: {
      id: string;
      orgId: string;
      title: string;
      type: string;
      objective: string | null;
      background: string | null;
      targetAudience: string | null;
      intendedDecision: string | null;
      status: string;
      startAt: Date | null;
      endAt: Date | null;
      createdBy: string;
      createdByName: string;
      cadence: string | null;
      recurrenceEndAt: Date | null;
      recurringMode: string | null;
      masterPrompt: string | null;
      linkedSequence: unknown;
      sessionTemplateId: string | null;
      sessionsCompleted: number;
      sessionsTotal: number;
      percent: number;
      health: string;
      createdAt: Date;
      updatedAt: Date;
    },
    nowMs: number = Date.now(),
  ): CampaignDto {
    const steps = parseLinkedSequence(d.linkedSequence);
    return {
      id: d.id,
      orgId: d.orgId,
      title: d.title,
      type: d.type as CampaignDto['type'],
      objective: d.objective,
      background: d.background,
      targetAudience: d.targetAudience,
      intendedDecision: d.intendedDecision,
      status: resolveCampaignStatus(
        d.status as CampaignDto['status'],
        d.startAt,
        d.endAt,
        nowMs,
      ),
      startAt: d.startAt?.toISOString() ?? null,
      endAt: d.endAt?.toISOString() ?? null,
      createdBy: d.createdBy,
      createdByName: d.createdByName,
      cadence: d.cadence,
      recurrenceEndAt: d.recurrenceEndAt?.toISOString() ?? null,
      recurringMode: (d.recurringMode as CampaignDto['recurringMode']) ?? null,
      masterPrompt: d.masterPrompt,
      linkedSequence: steps.map((s) => ({
        id: s.id,
        title: s.title,
        order: s.order,
        sessionId: s.sessionId,
        aiDraftedAt: stepDraftedAtIso(s.aiDraftedAt),
      })),
      sessionTemplateId: d.sessionTemplateId,
      sessionsCompleted: d.sessionsCompleted,
      sessionsTotal: d.sessionsTotal,
      percent: d.percent,
      health: (d.health as HealthStatus) ?? 'no_schedule',
      createdAt: d.createdAt.toISOString(),
      updatedAt: d.updatedAt.toISOString(),
    };
  }
}
