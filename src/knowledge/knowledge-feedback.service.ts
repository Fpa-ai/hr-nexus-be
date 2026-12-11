import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type {
  KnowledgeAuditAction,
  KnowledgeFeedback as KnowledgeFeedbackDto,
} from '@pulsefeedback/shared';
import { isDbId } from '../prisma/id.util';
import { PrismaService } from '../prisma/prisma.service';
import { ResolveKnowledgeFeedbackDto, SubmitKnowledgeFeedbackDto } from './dto/knowledge-feedback.dto';

@Injectable()
export class KnowledgeFeedbackService {
  private readonly logger = new Logger(KnowledgeFeedbackService.name);

  constructor(private readonly prisma: PrismaService) {}

  private async recordAudit(
    orgId: string,
    sourceId: string | null,
    actorUserId: string,
    action: KnowledgeAuditAction,
    outcome: string,
    metadata: Record<string, string | number | boolean | null> | null = null,
  ): Promise<void> {
    try {
      await this.prisma.knowledgeAuditEvent.create({
        data: {
          orgId,
          sourceId,
          actorUserId,
          action,
          outcome,
          metadata: metadata ?? Prisma.JsonNull,
        },
      });
    } catch {
      this.logger.warn(`Failed to record knowledge audit event "${action}".`);
    }
  }

  async submit(
    orgId: string,
    userId: string,
    dto: SubmitKnowledgeFeedbackDto,
  ): Promise<KnowledgeFeedbackDto> {
    if (!dto.rating && !dto.issueType) {
      throw new BadRequestException('Provide at least a rating or an issue type.');
    }

    let citationSourceId: string | null = null;
    let citationSourceVersion: number | null = null;
    let ownerUserId: string | null = null;
    let routed = false;

    if (dto.citationSourceId) {
      const source = await this.prisma.knowledgeSource.findFirst({
        where: { id: dto.citationSourceId, orgId },
      });
      if (!source) {
        throw new BadRequestException('The referenced source does not exist in this organization.');
      }
      citationSourceId = source.id;
      citationSourceVersion = dto.citationSourceVersion ?? source.version;
      if (source.ownerUserId) {
        ownerUserId = source.ownerUserId;
        routed = true;
      }
    }
    const citationChunkId =
      dto.citationChunkId && isDbId(dto.citationChunkId) ? dto.citationChunkId : null;

    if (dto.answerRef) {
      const existing = await this.prisma.knowledgeFeedback.findFirst({
        where: { orgId, actorUserId: userId, answerRef: dto.answerRef.trim() },
      });
      if (existing) {
        const updated = await this.prisma.knowledgeFeedback.update({
          where: { id: existing.id },
          data: {
            rating: dto.rating ?? existing.rating,
            issueType: dto.issueType ?? existing.issueType,
            explanation: dto.explanation?.trim() || existing.explanation,
            surface: dto.surface ?? existing.surface,
            ...(citationSourceId
              ? {
                  citationSourceId,
                  citationSourceVersion,
                  ownerUserId,
                  routed,
                }
              : {}),
            ...(citationChunkId ? { citationChunkId } : {}),
          },
        });
        return this.toDto(updated);
      }
    }

    const doc = await this.prisma.knowledgeFeedback.create({
      data: {
        orgId,
        actorUserId: userId,
        rating: dto.rating ?? null,
        issueType: dto.issueType ?? null,
        explanation: dto.explanation?.trim() || null,
        surface: dto.surface ?? null,
        answerRef: dto.answerRef?.trim() || null,
        citationSourceId,
        citationSourceVersion,
        citationChunkId,
        status: 'open',
        ownerUserId,
        routed,
      },
    });

    await this.recordAudit(
      orgId,
      citationSourceId,
      userId,
      'feedback_submitted',
      routed
        ? 'Feedback submitted and routed to the configured owner.'
        : 'Feedback submitted; no owner configured, added to the fallback queue.',
      { routed, hasCitation: Boolean(citationSourceId) },
    );

    return this.toDto(doc);
  }

  async list(
    orgId: string,
    userId: string,
    canManage: boolean,
    filters: { status?: string } = {},
  ): Promise<KnowledgeFeedbackDto[]> {
    const docs = await this.prisma.knowledgeFeedback.findMany({
      where: {
        orgId,
        ...(canManage ? {} : { ownerUserId: userId }),
        ...(filters.status ? { status: filters.status } : {}),
      },
      orderBy: { createdAt: 'desc' },
    });
    return docs.map((d) => this.toDto(d));
  }

  async resolve(
    orgId: string,
    userId: string,
    canManage: boolean,
    id: string,
    dto: ResolveKnowledgeFeedbackDto,
  ): Promise<KnowledgeFeedbackDto> {
    if (!isDbId(id)) throw new NotFoundException('Feedback not found.');
    const doc = await this.prisma.knowledgeFeedback.findFirst({
      where: { id, orgId },
    });
    if (!doc) throw new NotFoundException('Feedback not found.');

    const isAssignedOwner = Boolean(doc.ownerUserId) && doc.ownerUserId === userId;
    if (!canManage && !isAssignedOwner) {
      throw new ForbiddenException('You are not authorized to resolve this feedback item.');
    }

    const fromStatus = doc.status;
    const resolved =
      dto.status === 'resolved' || dto.status === 'dismissed'
        ? { resolvedBy: userId, resolvedAt: new Date() }
        : { resolvedBy: null, resolvedAt: null };

    const updated = await this.prisma.knowledgeFeedback.update({
      where: { id },
      data: {
        status: dto.status,
        resolutionNote: dto.resolutionNote?.trim() || null,
        ...resolved,
      },
    });

    await this.recordAudit(
      orgId,
      updated.citationSourceId,
      userId,
      'feedback_status_changed',
      `Feedback status changed from "${fromStatus}" to "${dto.status}".`,
      { fromStatus, toStatus: dto.status },
    );

    return this.toDto(updated);
  }

  private toDto(d: {
    id: string;
    orgId: string;
    actorUserId: string;
    rating: string | null;
    issueType: string | null;
    explanation: string | null;
    surface: string | null;
    answerRef: string | null;
    citationSourceId: string | null;
    citationSourceVersion: number | null;
    citationChunkId: string | null;
    status: string;
    ownerUserId: string | null;
    routed: boolean;
    resolvedBy: string | null;
    resolvedAt: Date | null;
    resolutionNote: string | null;
    createdAt: Date;
    updatedAt: Date;
  }): KnowledgeFeedbackDto {
    return {
      id: d.id,
      orgId: d.orgId,
      actorUserId: d.actorUserId,
      rating: d.rating as KnowledgeFeedbackDto['rating'],
      issueType: d.issueType as KnowledgeFeedbackDto['issueType'],
      explanation: d.explanation,
      surface: d.surface as KnowledgeFeedbackDto['surface'],
      answerRef: d.answerRef,
      citationSourceId: d.citationSourceId,
      citationSourceVersion: d.citationSourceVersion,
      citationChunkId: d.citationChunkId,
      status: d.status as KnowledgeFeedbackDto['status'],
      ownerUserId: d.ownerUserId,
      routed: d.routed,
      resolvedBy: d.resolvedBy,
      resolvedAt: d.resolvedAt ? d.resolvedAt.toISOString() : null,
      resolutionNote: d.resolutionNote,
      createdAt: d.createdAt.toISOString(),
      updatedAt: d.updatedAt.toISOString(),
    };
  }
}