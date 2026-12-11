import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { AssignableRole, OrgUser } from '@pulsefeedback/shared';
import { AuditService } from '../roles/audit.service';
import {
  RoleAuthorityService,
  isOwnerRole,
  mayAssign,
  type Actor,
  type Caller,
  type RoleLike,
} from '../roles/role-authority.service';
import { isDbId } from '../prisma/id.util';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class UsersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly authority: RoleAuthorityService,
    private readonly audit: AuditService,
  ) {}

  async list(caller: Caller): Promise<{ items: OrgUser[] }> {
    const actor = await this.authority.loadActor(caller, 'users:read');
    const [userDocs, roleDocs] = await Promise.all([
      this.prisma.user.findMany({
        where: { orgId: actor.orgId },
        orderBy: { name: 'asc' },
      }),
      this.prisma.role.findMany({ where: { orgId: actor.orgId } }),
    ]);
    const roleById = new Map<string, RoleLike>(
      roleDocs.map((r) => [
        r.id,
        {
          id: r.id,
          name: r.name,
          permissions: r.permissions,
          kind:
            r.kind === 'custom' || r.kind === 'owner' ? r.kind : undefined,
          grants: r.grants,
        },
      ]),
    );

    return {
      items: userDocs.map((u) => {
        const role = roleById.get(u.roleId);
        const blocked = this.changeBlockedReason(actor, u.id, role);
        return {
          ...this.toOrgUser(u, role?.name ?? 'Unknown', role?.kind),
          canChangeRole: blocked === null,
          roleChangeBlockedReason: blocked,
        };
      }),
    };
  }

  /** Roles the caller may hand out: org-scoped, never Owner, never beyond their own authority. */
  async assignableRoles(caller: Caller): Promise<{ items: AssignableRole[] }> {
    const actor = await this.authority.loadActor(caller, 'users:write');
    const docs = await this.prisma.role.findMany({
      where: { orgId: actor.orgId },
      orderBy: { name: 'asc' },
    });
    return {
      items: docs
        .map((r) => ({
          id: r.id,
          name: r.name,
          kind: r.kind === 'custom' ? ('custom' as const) : ('system' as const),
          permissions: r.permissions,
          grants: r.grants,
          kindRaw: r.kind,
        }))
        .filter((r) =>
          mayAssign(actor, {
            id: r.id,
            name: r.name,
            permissions: r.permissions,
            kind:
              r.kindRaw === 'custom' || r.kindRaw === 'owner'
                ? r.kindRaw
                : undefined,
            grants: r.grants,
          }),
        )
        .map(({ id, name, kind }) => ({ id, name, kind })),
    };
  }

  async assignRole(
    caller: Caller,
    userId: string,
    roleId: string,
  ): Promise<OrgUser> {
    const actor = await this.authority.loadActor(caller, 'users:write');

    if (!isDbId(userId) || !isDbId(roleId)) {
      throw new BadRequestException('Invalid user or role id');
    }
    if (userId === actor.userId) {
      throw new ForbiddenException('You cannot change your own role.');
    }

    const roleRow = await this.prisma.role.findFirst({
      where: { id: roleId, orgId: actor.orgId },
    });
    if (!roleRow) {
      throw new BadRequestException('Role not found in this organization');
    }
    const role: RoleLike = {
      id: roleRow.id,
      name: roleRow.name,
      permissions: roleRow.permissions,
      kind:
        roleRow.kind === 'custom' || roleRow.kind === 'owner'
          ? roleRow.kind
          : undefined,
      grants: roleRow.grants,
    };
    const target = await this.prisma.user.findFirst({
      where: { id: userId, orgId: actor.orgId },
    });
    if (!target) throw new NotFoundException('User not found');

    if (isOwnerRole(role)) {
      throw new ForbiddenException(
        'Owner access cannot be assigned through role assignment.',
      );
    }
    if (!mayAssign(actor, role)) {
      throw new ForbiddenException(
        'You cannot assign a role with permissions beyond your own.',
      );
    }
    const currentRow = await this.prisma.role.findFirst({
      where: { id: target.roleId, orgId: actor.orgId },
    });
    const current: RoleLike | null = currentRow
      ? {
          id: currentRow.id,
          name: currentRow.name,
          permissions: currentRow.permissions,
          kind:
            currentRow.kind === 'custom' || currentRow.kind === 'owner'
              ? currentRow.kind
              : undefined,
          grants: currentRow.grants,
        }
      : null;
    if (current && isOwnerRole(current)) {
      throw new ForbiddenException(
        "The Owner's role is protected and cannot be changed here.",
      );
    }
    if (current && !mayAssign(actor, current)) {
      throw new ForbiddenException(
        'You cannot change the role of a user whose current role is beyond your authority.',
      );
    }

    const updateResult = await this.prisma.user.updateMany({
      where: {
        id: target.id,
        orgId: actor.orgId,
        roleId: target.roleId,
      },
      data: { roleId: role.id },
    });
    if (updateResult.count === 0) {
      throw new ConflictException(
        "This user's role changed since you loaded it. Reload and try again.",
      );
    }

    const stillThere = await this.prisma.role.findFirst({
      where: { id: role.id, orgId: actor.orgId },
    });
    if (!stillThere) {
      await this.prisma.user.updateMany({
        where: { id: target.id, orgId: actor.orgId, roleId: role.id },
        data: { roleId: target.roleId },
      });
      throw new ConflictException(
        'That role was deleted while you were assigning it.',
      );
    }

    const updated = await this.prisma.user.findUnique({ where: { id: target.id } });
    if (!updated) throw new NotFoundException('User not found');

    await this.audit.record({
      orgId: actor.orgId,
      action: 'user.role.assign',
      actorId: actor.userId,
      targetUserId: target.id,
      targetRoleId: role.id,
      detail: { fromRoleId: target.roleId, toRoleId: role.id },
    });

    return {
      ...this.toOrgUser(updated, role.name, role.kind),
      canChangeRole: true,
      roleChangeBlockedReason: null,
    };
  }

  private changeBlockedReason(
    actor: Actor,
    userId: string,
    currentRole: RoleLike | undefined,
  ): string | null {
    if (!actor.legacyPermissions.has('users:write')) {
      return 'You do not have permission to change roles.';
    }
    if (userId === actor.userId) return 'You cannot change your own role.';
    if (currentRole && isOwnerRole(currentRole)) {
      return "The Owner's role is protected and cannot be changed here.";
    }
    if (currentRole && !mayAssign(actor, currentRole)) {
      return "This user's current role is beyond your authority.";
    }
    return null;
  }

  private toOrgUser(
    u: {
      id: string;
      orgId: string;
      email: string;
      name: string;
      roleId: string;
      locale: string;
      createdAt: Date;
    },
    roleName: string,
    kind?: 'custom' | 'owner',
  ): OrgUser {
    return {
      id: u.id,
      orgId: u.orgId,
      email: u.email,
      name: u.name,
      roleId: u.roleId,
      roleName,
      roleKind: kind === 'custom' ? 'custom' : 'system',
      locale: u.locale ?? 'en',
      createdAt: (u.createdAt ?? new Date()).toISOString(),
    };
  }
}