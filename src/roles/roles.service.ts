import { Injectable } from '@nestjs/common';
import type { PermissionKey, Role as RoleDto } from '@pulsefeedback/shared';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class RolesService {
  constructor(private readonly prisma: PrismaService) {}

  async list(orgId: string): Promise<{ items: RoleDto[] }> {
    const docs = await this.prisma.role.findMany({
      where: { orgId },
      orderBy: { name: 'asc' },
    });

    return {
      items: docs.map((d) => ({
        id: d.id,
        orgId: d.orgId,
        name: d.name,
        permissions: (d.permissions ?? []) as PermissionKey[],
        kind: d.kind === 'custom' ? ('custom' as const) : ('system' as const),
      })),
    };
  }
}