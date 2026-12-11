import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type {
  CreateSessionTemplateInput,
  DuplicateSessionTemplateInput,
  ReportTemplate as ReportTemplateDto,
  SessionTemplate as SessionTemplateDto,
  SessionTemplateStatus,
  SessionTemplateVisibility,
  SessionTopic,
  SessionType,
  UpdateSessionTemplateInput,
} from '@pulsefeedback/shared';
import { isDbId } from '../prisma/id.util';
import { PrismaService } from '../prisma/prisma.service';

export type TemplateActor = { orgId: string; userId: string };

export type TemplateTopicInput = Omit<SessionTopic, 'order'> & {
  order?: number;
};
type WithTopicInput<T> = Omit<T, 'topics'> & { topics?: TemplateTopicInput[] };

export interface ListSessionTemplatesFilter {
  sessionType?: SessionType;
  status?: SessionTemplateStatus | 'all';
  visibility?: SessionTemplateVisibility;
  category?: string;
  pack?: string;
  tag?: string;
  search?: string;
}

export function normalizeTemplateTopics(
  topics: TemplateTopicInput[] | undefined,
  sessionType: SessionType,
): SessionTopic[] {
  return (topics ?? []).map((t, i) => {
    const topic: SessionTopic = {
      id: t.id || `t${i + 1}`,
      title: t.title.trim(),
      order: t.order ?? i + 1,
    };
    if (sessionType !== 'survey' || !t.responseType) return topic;

    topic.responseType = t.responseType;
    const options = [
      ...new Set((t.options ?? []).map((o) => o.trim()).filter(Boolean)),
    ];
    if (t.responseType === 'multiple_choice' && options.length < 2) {
      throw new BadRequestException(
        `Topic "${topic.title}" is multiple choice and needs at least 2 options`,
      );
    }
    if (t.responseType === 'scale' && options.length === 1) {
      throw new BadRequestException(
        `Topic "${topic.title}" scale labels need at least 2 options`,
      );
    }
    if (
      (t.responseType === 'multiple_choice' || t.responseType === 'scale') &&
      options.length > 0
    ) {
      topic.options = options;
    }
    return topic;
  });
}

export function sessionTemplateAccessWhere(
  actor: TemplateActor,
): Prisma.SessionTemplateWhereInput {
  const own: Prisma.SessionTemplateWhereInput[] = isDbId(actor.userId)
    ? [{ orgId: actor.orgId, visibility: 'private', createdBy: actor.userId }]
    : [];
  return {
    OR: [
      { orgId: null },
      { orgId: actor.orgId, visibility: { not: 'private' } },
      ...own,
    ],
  };
}

@Injectable()
export class TemplatesService {
  constructor(private readonly prisma: PrismaService) {}

  async listReportTemplates(orgId: string, sessionType?: SessionType) {
    const docs = await this.prisma.reportTemplate.findMany({
      where: {
        OR: [{ orgId: null }, { orgId }],
      },
      orderBy: { name: 'asc' },
    });
    let items = docs.map((d) => this.toReportDto(d));
    if (sessionType) {
      items = items.filter((t) => t.sessionTypes.includes(sessionType));
    }
    return { items };
  }

  async findReportTemplate(
    orgId: string,
    id: string,
  ): Promise<ReportTemplateDto | null> {
    if (!isDbId(id)) return null;
    const doc = await this.prisma.reportTemplate.findFirst({
      where: {
        id,
        OR: [{ orgId: null }, { orgId }],
      },
    });
    return doc ? this.toReportDto(doc) : null;
  }

  async list(orgId: string, sessionType?: SessionType) {
    return this.listReportTemplates(orgId, sessionType);
  }

  async listSessionTemplates(
    actor: TemplateActor,
    query: ListSessionTemplatesFilter = {},
  ) {
    const and: Prisma.SessionTemplateWhereInput[] = [
      sessionTemplateAccessWhere(actor),
    ];
    const status = query.status ?? 'published';
    if (status === 'published') {
      and.push({ status: 'published' });
    } else if (status !== 'all') {
      and.push({ status });
    }

    if (query.visibility === 'system') and.push({ orgId: null });
    else if (query.visibility === 'organization') {
      and.push({ orgId: { not: null }, visibility: { not: 'private' } });
    } else if (query.visibility === 'private') {
      and.push({ visibility: 'private' });
    }
    if (query.sessionType) and.push({ sessionType: query.sessionType });
    if (query.category) and.push({ category: query.category });
    if (query.pack) and.push({ pack: query.pack });
    if (query.tag) and.push({ tags: { has: query.tag } });
    if (query.search?.trim()) {
      const q = query.search.trim();
      and.push({
        OR: [
          { name: { contains: q, mode: 'insensitive' } },
          { description: { contains: q, mode: 'insensitive' } },
          { tags: { has: q } },
        ],
      });
    }

    const docs = await this.prisma.sessionTemplate.findMany({
      where: { AND: and },
      orderBy: { name: 'asc' },
    });
    return { items: docs.map((d) => this.toSessionDto(d)) };
  }

  async getSessionTemplate(actor: TemplateActor, id: string) {
    const doc = await this.findAccessible(actor, id);
    return this.toSessionDto(doc);
  }

  async createSessionTemplate(
    actor: TemplateActor,
    input: WithTopicInput<CreateSessionTemplateInput>,
  ) {
    const doc = await this.prisma.sessionTemplate.create({
      data: {
        orgId: actor.orgId,
        name: input.name.trim(),
        description: input.description?.trim() ?? '',
        sessionType: input.sessionType,
        goalPrompt: input.goalPrompt ?? null,
        topics: normalizeTemplateTopics(input.topics, input.sessionType) as unknown as Prisma.InputJsonValue,
        tone: input.tone ?? null,
        category: input.category?.trim() || 'Other',
        tags: input.tags ?? [],
        audience: input.audience?.trim() ?? '',
        estimatedDurationMinutes: input.estimatedDurationMinutes ?? 15,
        visibility: input.visibility ?? 'organization',
        createdBy: isDbId(actor.userId) ? actor.userId : null,
        status: input.status ?? 'published',
        rolloutSuggestion: input.rolloutSuggestion?.trim() ?? '',
        version: 1,
      },
    });
    return this.toSessionDto(doc);
  }

  async updateSessionTemplate(
    actor: TemplateActor,
    id: string,
    input: WithTopicInput<UpdateSessionTemplateInput>,
  ) {
    const existing = await this.findAccessible(actor, id);
    if (existing.orgId === null) {
      throw new ForbiddenException(
        'System templates are read-only. Duplicate the template to customize it.',
      );
    }

    const data: Prisma.SessionTemplateUpdateInput = {};
    if (input.name !== undefined) data.name = input.name.trim();
    if (input.description !== undefined) data.description = input.description.trim();
    if (input.sessionType !== undefined) data.sessionType = input.sessionType;
    if (input.goalPrompt !== undefined) data.goalPrompt = input.goalPrompt;
    if (input.tone !== undefined) data.tone = input.tone;
    if (input.category !== undefined) data.category = input.category.trim() || 'Other';
    if (input.tags !== undefined) data.tags = input.tags;
    if (input.audience !== undefined) data.audience = input.audience.trim();
    if (input.estimatedDurationMinutes !== undefined) {
      data.estimatedDurationMinutes = input.estimatedDurationMinutes;
    }
    if (input.visibility !== undefined) data.visibility = input.visibility;
    if (input.status !== undefined) data.status = input.status;
    if (input.rolloutSuggestion !== undefined) {
      data.rolloutSuggestion = input.rolloutSuggestion.trim();
    }
    if (input.topics !== undefined || input.sessionType !== undefined) {
      data.topics = normalizeTemplateTopics(
        input.topics ?? (existing.topics as unknown as SessionTopic[]),
        (input.sessionType ?? existing.sessionType) as SessionType,
      ) as unknown as Prisma.InputJsonValue;
    }
    if (Object.keys(data).length === 0) return this.toSessionDto(existing);

    data.version = { increment: 1 };
    const doc = await this.prisma.sessionTemplate.update({
      where: { id: existing.id },
      data,
    });
    return this.toSessionDto(doc);
  }

  async duplicateSessionTemplate(
    actor: TemplateActor,
    id: string,
    input: DuplicateSessionTemplateInput = {},
  ) {
    const src = await this.findAccessible(actor, id);
    const sessionType = src.sessionType as SessionType;
    const doc = await this.prisma.sessionTemplate.create({
      data: {
        orgId: actor.orgId,
        name: input.name?.trim() || `${src.name} (copy)`,
        description: src.description,
        sessionType,
        goalPrompt: src.goalPrompt,
        topics: normalizeTemplateTopics(
          Array.isArray(src.topics) ? (src.topics as unknown as SessionTopic[]) : [],
          sessionType,
        ) as unknown as Prisma.InputJsonValue,
        tone: src.tone,
        category: src.category ?? 'Other',
        tags: src.tags,
        audience: src.audience,
        estimatedDurationMinutes: src.estimatedDurationMinutes,
        visibility: input.visibility ?? 'organization',
        createdBy: isDbId(actor.userId) ? actor.userId : null,
        status: input.status ?? 'draft',
        rolloutSuggestion: src.rolloutSuggestion,
        sourceTemplateId: src.id,
        version: 1,
      },
    });
    return this.toSessionDto(doc);
  }

  private async findAccessible(actor: TemplateActor, id: string) {
    if (!isDbId(id)) throw new NotFoundException('Session template not found');
    const doc = await this.prisma.sessionTemplate.findFirst({
      where: {
        AND: [{ id }, sessionTemplateAccessWhere(actor)],
      },
    });
    if (!doc) throw new NotFoundException('Session template not found');
    return doc;
  }

  private toReportDto(d: {
    id: string;
    orgId: string | null;
    name: string;
    description: string;
    kind: string;
    sessionTypes: string[];
  }): ReportTemplateDto {
    return {
      id: d.id,
      orgId: d.orgId,
      name: d.name,
      description: d.description ?? '',
      kind: d.kind as ReportTemplateDto['kind'],
      sessionTypes: (d.sessionTypes as SessionType[]) ?? ['one_on_one', 'survey'],
    };
  }

  toSessionDto(d: {
    id: string;
    orgId: string | null;
    name: string;
    description: string;
    sessionType: string;
    goalPrompt: string | null;
    topics: unknown;
    tone: string | null;
    category: string;
    tags: string[];
    audience: string;
    estimatedDurationMinutes: number;
    visibility: string;
    createdBy: string | null;
    version: number;
    status: string;
    rolloutSuggestion: string;
    pack: string | null;
    sourceTemplateId: string | null;
    createdAt: Date;
    updatedAt: Date;
  }): SessionTemplateDto {
    const isSystem = !d.orgId;
    return {
      id: d.id,
      orgId: isSystem ? null : d.orgId,
      name: d.name,
      description: d.description,
      sessionType: d.sessionType as SessionType,
      goalPrompt: d.goalPrompt,
      topics: Array.isArray(d.topics) ? (d.topics as SessionTopic[]) : [],
      tone: d.tone,
      createdAt: d.createdAt.toISOString(),
      category: d.category ?? 'Other',
      tags: d.tags,
      audience: d.audience,
      estimatedDurationMinutes: d.estimatedDurationMinutes,
      visibility: isSystem
        ? 'system'
        : ((d.visibility as SessionTemplateVisibility) ?? 'organization'),
      createdBy: d.createdBy,
      updatedAt: d.updatedAt.toISOString(),
      version: d.version,
      status: d.status as SessionTemplateStatus,
      rolloutSuggestion: d.rolloutSuggestion,
      pack: d.pack,
      sourceTemplateId: d.sourceTemplateId,
      readOnly: isSystem,
    };
  }
}