import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { URL } from 'url';
import type {
  KnowledgeAuditAction,
  KnowledgeWebApproval as KnowledgeWebApprovalDto,
} from '@pulsefeedback/shared';
import { isDbId } from '../prisma/id.util';
import { PrismaService } from '../prisma/prisma.service';
import { CreateWebApprovalDto } from './dto/web-approval.dto';
import { isForbiddenAddress, parseAndValidateUrlShape, WebFetchError } from './web-ssrf-guard.util';

@Injectable()
export class KnowledgeWebApprovalService {
  private readonly logger = new Logger(KnowledgeWebApprovalService.name);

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

  private normalizeValue(type: 'exact_url' | 'domain', url: URL): string {
    return type === 'domain' ? `${url.protocol}//${url.host}` : url.toString();
  }

  async create(orgId: string, userId: string, dto: CreateWebApprovalDto): Promise<KnowledgeWebApprovalDto> {
    let url: URL;
    try {
      url = parseAndValidateUrlShape(dto.value);
    } catch (err) {
      throw new BadRequestException(err instanceof WebFetchError ? err.message : 'Invalid URL.');
    }
    if (/^[0-9a-fA-F.:]+$/.test(url.hostname) && isForbiddenAddress(url.hostname)) {
      throw new BadRequestException('This URL resolves to a non-public address and cannot be approved.');
    }

    const value = this.normalizeValue(dto.type, url);

    let doc;
    try {
      doc = await this.prisma.knowledgeWebApproval.create({
        data: {
          orgId,
          type: dto.type,
          value,
          status: 'active',
          createdBy: userId,
        },
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new BadRequestException('This URL/domain is already approved for this organization.');
      }
      throw err;
    }

    await this.recordAudit(orgId, userId, 'web_approval_created', 'Web approval created.', {
      type: dto.type,
    });

    return this.toDto(doc);
  }

  async list(orgId: string): Promise<KnowledgeWebApprovalDto[]> {
    const docs = await this.prisma.knowledgeWebApproval.findMany({
      where: { orgId },
      orderBy: { createdAt: 'desc' },
    });
    return docs.map((d) => this.toDto(d));
  }

  async revoke(orgId: string, userId: string, id: string): Promise<KnowledgeWebApprovalDto> {
    if (!isDbId(id)) throw new NotFoundException('Approval entry not found.');
    const existing = await this.prisma.knowledgeWebApproval.findFirst({
      where: { id, orgId },
    });
    if (!existing) throw new NotFoundException('Approval entry not found.');
    if (existing.status === 'revoked') {
      throw new BadRequestException('This entry is already revoked.');
    }
    const doc = await this.prisma.knowledgeWebApproval.update({
      where: { id },
      data: {
        status: 'revoked',
        revokedBy: userId,
        revokedAt: new Date(),
      },
    });

    await this.recordAudit(orgId, userId, 'web_approval_revoked', 'Web approval revoked.');

    return this.toDto(doc);
  }

  async isUrlApproved(orgId: string, candidate: URL): Promise<boolean> {
    const exactValue = candidate.toString();
    const domainValue = `${candidate.protocol}//${candidate.host}`;
    const match = await this.prisma.knowledgeWebApproval.findFirst({
      where: {
        orgId,
        status: 'active',
        OR: [
          { type: 'exact_url', value: exactValue },
          { type: 'domain', value: domainValue },
        ],
      },
    });
    return !!match;
  }

  private toDto(d: {
    id: string;
    orgId: string;
    type: string;
    value: string;
    status: string;
    createdBy: string;
    createdAt: Date;
    revokedBy: string | null;
    revokedAt: Date | null;
  }): KnowledgeWebApprovalDto {
    return {
      id: d.id,
      orgId: d.orgId,
      type: d.type as KnowledgeWebApprovalDto['type'],
      value: d.value,
      status: d.status as KnowledgeWebApprovalDto['status'],
      createdBy: d.createdBy,
      createdAt: d.createdAt.toISOString(),
      revokedBy: d.revokedBy,
      revokedAt: d.revokedAt ? d.revokedAt.toISOString() : null,
    };
  }
}