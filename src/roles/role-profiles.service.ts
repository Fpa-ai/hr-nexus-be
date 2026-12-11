import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  REGISTRY_VERSION,
  ROLE_PROFILE_DEFS,
  getRoleProfileDef,
  isGrantKey,
  normalizeGrants,
  type LegacyRoleSummary,
  type RoleProfileDef,
  type RoleProfileItem,
  type RoleProfilesResponse,
} from '@pulsefeedback/shared';
import { isDbId } from '../prisma/id.util';
import { PrismaService } from '../prisma/prisma.service';
import type { Caller } from './role-authority.service';

export type { Caller };

interface Context {
  legacyRoles: LegacyRoleSummary[];
  ownerRoleId: string | null;
  profileByKey: Map<
    string,
    { grants: string[]; version: number; updatedAt?: Date }
  >;
}

@Injectable()
export class RoleProfilesService {
  constructor(private readonly prisma: PrismaService) {}

  async list(caller: Caller): Promise<RoleProfilesResponse> {
    const orgId = this.requireOrgId(caller.orgId);
    const ctx = await this.loadContext(orgId);
    const items = ROLE_PROFILE_DEFS.map((d) => this.buildItem(d, ctx, caller));

    const linkedIds = new Set(
      items.map((i) => i.legacyRole?.id).filter((id): id is string => !!id),
    );
    const unlinkedLegacyRoles = ctx.legacyRoles
      .filter((r) => !linkedIds.has(r.id))
      .sort((a, b) => a.name.localeCompare(b.name));

    return { registryVersion: REGISTRY_VERSION, items, unlinkedLegacyRoles };
  }

  async updateGrants(
    caller: Caller,
    profileKey: string,
    grants: unknown,
    expectedVersion: unknown,
  ): Promise<RoleProfileItem> {
    const orgId = this.requireOrgId(caller.orgId);

    const profileDef = getRoleProfileDef(profileKey);
    if (!profileDef) throw new NotFoundException('Unknown role profile');

    if (!Array.isArray(grants) || !grants.every(isGrantKey)) {
      throw new BadRequestException('Unknown or malformed permission key');
    }
    if (new Set(grants).size !== grants.length) {
      throw new BadRequestException('Duplicate permission keys');
    }
    if (
      typeof expectedVersion !== 'number' ||
      !Number.isInteger(expectedVersion) ||
      expectedVersion < 0
    ) {
      throw new BadRequestException('Invalid expectedVersion');
    }

    const ctx = await this.loadContext(orgId);
    const reason = this.readOnlyReason(profileDef, ctx, caller);
    if (reason) throw new ForbiddenException(reason);

    const next = normalizeGrants(grants);

    if (expectedVersion === 0) {
      try {
        await this.prisma.roleProfile.create({
          data: {
            orgId,
            profileKey: profileDef.profileKey,
            grants: next,
            version: 1,
            updatedBy: caller.userId,
          },
        });
      } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
          throw new ConflictException(
            'This profile was saved by someone else. Reload and try again.',
          );
        }
        throw err;
      }
    } else {
      const updated = await this.prisma.roleProfile.updateMany({
        where: { orgId, profileKey: profileDef.profileKey, version: expectedVersion },
        data: { grants: next, updatedBy: caller.userId, version: { increment: 1 } },
      });
      if (updated.count === 0) {
        throw new ConflictException(
          'This profile changed since you loaded it. Reload and try again.',
        );
      }
    }

    const fresh = await this.loadContext(orgId);
    return this.buildItem(profileDef, fresh, caller);
  }

  private requireOrgId(orgId: string): string {
    if (!isDbId(orgId)) {
      throw new ForbiddenException('Invalid organization');
    }
    return orgId;
  }

  private async loadContext(orgId: string): Promise<Context> {
    const [roleDocs, profileDocs, counts] = await Promise.all([
      this.prisma.role.findMany({
        where: { orgId, NOT: { kind: 'custom' } },
      }),
      this.prisma.roleProfile.findMany({ where: { orgId } }),
      this.prisma.user.groupBy({
        by: ['roleId'],
        where: { orgId },
        _count: { _all: true },
      }),
    ]);
    const countByRole = new Map(counts.map((c) => [c.roleId, c._count._all]));
    const ownerRoleId = roleDocs.find((r) => r.kind === 'owner')?.id ?? null;
    const legacyRoles: LegacyRoleSummary[] = roleDocs.map((r) => ({
      id: r.id,
      name: r.name,
      permissions: [...(r.permissions ?? [])],
      userCount: countByRole.get(r.id) ?? 0,
    }));
    const profileByKey: Context['profileByKey'] = new Map(
      profileDocs.map((p) => [p.profileKey, p]),
    );
    return { legacyRoles, profileByKey, ownerRoleId };
  }

  private linkedLegacyRole(
    d: RoleProfileDef,
    ctx: Context,
  ): LegacyRoleSummary | null {
    if (d.profileKey === 'owner') {
      return ctx.legacyRoles.find((r) => r.id === ctx.ownerRoleId) ?? null;
    }
    if (!d.legacyRoleName) return null;
    return ctx.legacyRoles.find((r) => r.name === d.legacyRoleName) ?? null;
  }

  private readOnlyReason(
    d: RoleProfileDef,
    ctx: Context,
    caller: Caller,
  ): string | null {
    if (d.profileKey === 'owner') {
      return 'Owner is a protected system role and cannot be edited.';
    }
    if (d.kind === 'template') {
      return 'This is a template. Use Create Role to define a custom role of your own.';
    }
    if (!caller.permissions.includes('roles:write')) {
      return 'You do not have permission to edit roles.';
    }
    const linked = this.linkedLegacyRole(d, ctx);
    if (linked && linked.id === caller.roleId) {
      return 'You hold this role, so it cannot be changed from your own account.';
    }
    return null;
  }

  private buildItem(
    d: RoleProfileDef,
    ctx: Context,
    caller: Caller,
  ): RoleProfileItem {
    const legacyRole = this.linkedLegacyRole(d, ctx);
    const saved = ctx.profileByKey.get(d.profileKey);
    const reason = this.readOnlyReason(d, ctx, caller);
    return {
      profileKey: d.profileKey,
      name: d.name,
      description: d.description,
      kind: d.kind,
      legacyRole,
      config: saved
        ? {
            grants: normalizeGrants(saved.grants ?? []),
            version: saved.version,
            updatedAt: (saved.updatedAt ?? new Date()).toISOString(),
          }
        : null,
      assignable: legacyRole !== null && d.profileKey !== 'owner',
      userCount: legacyRole ? legacyRole.userCount : null,
      editable: reason === null,
      readOnlyReason: reason,
    };
  }
}