import { Injectable, NotFoundException } from '@nestjs/common';
import type { Organization as OrganizationDto } from '@pulsefeedback/shared';
import { PrismaService } from '../prisma/prisma.service';
import { UpdateOrgDto } from './dto/update-org.dto';

const ORG_PATCH_KEYS = [
  'name',
  'address',
  'country',
  'description',
  'website',
  'domain',
  'phone',
  'timezone',
  'foundedYear',
  'logoUrl',
  'accentColor',
  'accentSoft',
  'tagline',
  'aiSystemPrompt',
  'blockedTopics',
  'piiRedactionEnabled',
  'retentionDays',
  'archiveAfterDays',
  'softDeleteEnabled',
] as const;

@Injectable()
export class OrgService {
  constructor(private readonly prisma: PrismaService) {}

  async get(orgId: string): Promise<OrganizationDto> {
    const doc = await this.prisma.organization.findUnique({ where: { id: orgId } });
    if (!doc) throw new NotFoundException('Organization not found');
    return this.toDto(doc);
  }

  async update(orgId: string, dto: UpdateOrgDto): Promise<OrganizationDto> {
    const data: Record<string, unknown> = {};
    for (const key of ORG_PATCH_KEYS) {
      if (dto[key] !== undefined) {
        data[key] = dto[key];
      }
    }

    try {
      const doc = await this.prisma.organization.update({
        where: { id: orgId },
        data,
      });
      return this.toDto(doc);
    } catch {
      throw new NotFoundException('Organization not found');
    }
  }

  private toDto(doc: {
    id: string;
    name: string;
    slug: string;
    address: string | null;
    country: string | null;
    description: string | null;
    website: string | null;
    domain: string | null;
    phone: string | null;
    timezone: string | null;
    foundedYear: string | null;
    logoUrl: string | null;
    accentColor: string | null;
    accentSoft: string | null;
    tagline: string | null;
    aiSystemPrompt: string | null;
    blockedTopics: string[];
    piiRedactionEnabled: boolean;
    retentionDays: number;
    archiveAfterDays: number;
    softDeleteEnabled: boolean;
    createdAt: Date;
  }): OrganizationDto {
    return {
      id: doc.id,
      name: doc.name,
      slug: doc.slug,
      address: doc.address ?? null,
      country: doc.country ?? null,
      description: doc.description ?? null,
      website: doc.website ?? null,
      domain: doc.domain ?? null,
      phone: doc.phone ?? null,
      timezone: doc.timezone ?? null,
      foundedYear: doc.foundedYear ?? null,
      logoUrl: doc.logoUrl ?? null,
      accentColor: doc.accentColor ?? null,
      accentSoft: doc.accentSoft ?? null,
      tagline: doc.tagline ?? null,
      aiSystemPrompt: doc.aiSystemPrompt ?? null,
      blockedTopics: doc.blockedTopics ?? [],
      piiRedactionEnabled: doc.piiRedactionEnabled ?? true,
      retentionDays: doc.retentionDays ?? 365,
      archiveAfterDays: doc.archiveAfterDays ?? 90,
      softDeleteEnabled: doc.softDeleteEnabled ?? true,
      createdAt: (doc.createdAt ?? new Date()).toISOString(),
    };
  }
}