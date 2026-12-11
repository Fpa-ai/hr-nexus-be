import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  KNOWLEDGE_COLLECTION_LABELS,
  type KnowledgeAuditAction,
  type KnowledgeCollection,
  type KnowledgeCollectionRecord as KnowledgeCollectionDto,
} from '@pulsefeedback/shared';
import { isDbId } from '../prisma/id.util';
import { PrismaService } from '../prisma/prisma.service';
import { CreateKnowledgeCollectionDto, UpdateKnowledgeCollectionDto } from './dto/knowledge-collection.dto';

@Injectable()
export class KnowledgeCollectionService {
  private readonly logger = new Logger(KnowledgeCollectionService.name);

  constructor(private readonly prisma: PrismaService) {}

  private async recordAudit(
    orgId: string,
    actorUserId: string,
    action: KnowledgeAuditAction,
    outcome: string,
    metadata: Record<string, string | number | boolean | null> | null = null,
  ): Promise<void> {
    try {
      await this.prisma.knowledgeAuditEvent.create({
        data: {
          orgId,
          sourceId: null,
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

  async create(
    orgId: string,
    userId: string,
    dto: CreateKnowledgeCollectionDto,
  ): Promise<KnowledgeCollectionDto> {
    let doc;
    try {
      doc = await this.prisma.knowledgeCollection.create({
        data: {
          orgId,
          key: dto.key,
          name: dto.name?.trim() || KNOWLEDGE_COLLECTION_LABELS[dto.key],
          description: dto.description?.trim() || null,
          status: 'active',
          createdBy: userId,
        },
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new BadRequestException(`A collection for "${dto.key}" already exists for this organization.`);
      }
      throw err;
    }

    await this.recordAudit(orgId, userId, 'collection_created', 'Collection created.', {
      key: dto.key,
    });

    return this.toDto(doc, 0);
  }

  async list(orgId: string): Promise<KnowledgeCollectionDto[]> {
    const docs = await this.prisma.knowledgeCollection.findMany({
      where: { orgId },
      orderBy: { key: 'asc' },
    });
    const counts = await this.sourceCountsByCategory(orgId);
    return docs.map((d) => this.toDto(d, counts.get(d.key) ?? 0));
  }

  async getOne(orgId: string, id: string): Promise<KnowledgeCollectionDto> {
    const doc = await this.findOwnedOrThrow(orgId, id);
    const counts = await this.sourceCountsByCategory(orgId);
    return this.toDto(doc, counts.get(doc.key) ?? 0);
  }

  async update(
    orgId: string,
    userId: string,
    id: string,
    dto: UpdateKnowledgeCollectionDto,
  ): Promise<KnowledgeCollectionDto> {
    const existing = await this.findOwnedOrThrow(orgId, id);

    const changedFields: string[] = [];
    const data: Prisma.KnowledgeCollectionUpdateInput = {};
    if (dto.name !== undefined) {
      data.name = dto.name.trim() || existing.name;
      changedFields.push('name');
    }
    if (dto.description !== undefined) {
      data.description = dto.description?.trim() || null;
      changedFields.push('description');
    }

    const doc = await this.prisma.knowledgeCollection.update({
      where: { id: existing.id },
      data,
    });

    if (changedFields.length) {
      await this.recordAudit(orgId, userId, 'collection_updated', 'Collection metadata updated.', {
        fields: changedFields.join(','),
      });
    }

    const counts = await this.sourceCountsByCategory(orgId);
    return this.toDto(doc, counts.get(doc.key) ?? 0);
  }

  async archive(orgId: string, userId: string, id: string): Promise<KnowledgeCollectionDto> {
    const existing = await this.findOwnedOrThrow(orgId, id);
    if (existing.status === 'archived') {
      throw new BadRequestException('This collection is already archived.');
    }
    const doc = await this.prisma.knowledgeCollection.update({
      where: { id: existing.id },
      data: {
        status: 'archived',
        archivedBy: userId,
        archivedAt: new Date(),
      },
    });

    const counts = await this.sourceCountsByCategory(orgId);
    await this.recordAudit(orgId, userId, 'collection_archived', 'Collection archived.', {
      key: doc.key,
      sourceCountAtArchival: counts.get(doc.key) ?? 0,
    });

    return this.toDto(doc, counts.get(doc.key) ?? 0);
  }

  async assertCategoryAssignable(orgId: string, category: KnowledgeCollection): Promise<void> {
    const doc = await this.prisma.knowledgeCollection.findFirst({
      where: { orgId, key: category },
    });
    if (doc && doc.status === 'archived') {
      throw new BadRequestException(
        `The "${KNOWLEDGE_COLLECTION_LABELS[category]}" collection is archived and cannot accept new sources.`,
      );
    }
  }

  private async sourceCountsByCategory(orgId: string): Promise<Map<string, number>> {
    const rows = await this.prisma.knowledgeSource.groupBy({
      by: ['category'],
      where: { orgId, category: { not: null } },
      _count: { _all: true },
    });
    return new Map(
      rows
        .filter((r) => r.category !== null)
        .map((r) => [r.category as string, r._count._all]),
    );
  }

  private async findOwnedOrThrow(orgId: string, id: string) {
    if (!isDbId(id)) throw new NotFoundException('Collection not found.');
    const doc = await this.prisma.knowledgeCollection.findFirst({
      where: { id, orgId },
    });
    if (!doc) throw new NotFoundException('Collection not found.');
    return doc;
  }

  private toDto(
    d: {
      id: string;
      orgId: string;
      key: string;
      name: string;
      description: string | null;
      status: string;
      createdBy: string;
      archivedBy: string | null;
      archivedAt: Date | null;
      createdAt: Date;
      updatedAt: Date;
    },
    sourceCount: number,
  ): KnowledgeCollectionDto {
    return {
      id: d.id,
      orgId: d.orgId,
      key: d.key as KnowledgeCollectionDto['key'],
      name: d.name,
      description: d.description ?? null,
      status: d.status as KnowledgeCollectionDto['status'],
      sourceCount,
      createdBy: d.createdBy,
      archivedBy: d.archivedBy,
      archivedAt: d.archivedAt ? d.archivedAt.toISOString() : null,
      createdAt: d.createdAt.toISOString(),
      updatedAt: d.updatedAt.toISOString(),
    };
  }
}