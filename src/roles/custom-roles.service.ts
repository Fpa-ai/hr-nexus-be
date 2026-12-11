import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  CUSTOM_ROLE_DESCRIPTION_MAX,
  CUSTOM_ROLE_NAME_MAX,
  CUSTOM_ROLE_NAME_MIN,
  CUSTOM_ROLE_NAME_PATTERN,
  REGISTRY_VERSION,
  ROLE_PROFILE_DEFS,
  isGrantKey,
  normalizeGrants,
  normalizeRoleName,
  type CustomRoleItem,
  type CustomRolesResponse,
} from '@pulsefeedback/shared';
import { isDbId } from '../prisma/id.util';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from './audit.service';
import {
  RoleAuthorityService,
  isOwnerRole,
  isSubset,
  symmetricDifference,
  type Actor,
  type Caller,
} from './role-authority.service';

const RESERVED_NAMES = new Set(
  [...ROLE_PROFILE_DEFS.map((p) => p.name), 'Administrator', 'Super Admin'].map(
    (n) => n.toLowerCase(),
  ),
);

interface CustomRoleDoc {
  id: string;
  orgId: string;
  name: string;
  description?: string | null;
  grants: string[];
  version: number;
  kind: string | null;
  permissions: string[];
  createdAt: Date;
  updatedAt: Date;
}

interface CleanInput {
  name: string;
  description: string;
  grants: string[];
}

function isUniqueViolation(err: unknown): boolean {
  return (
    err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002'
  );
}

@Injectable()
export class CustomRolesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly authority: RoleAuthorityService,
    private readonly audit: AuditService,
  ) {}

  async list(caller: Caller): Promise<CustomRolesResponse> {
    const actor = await this.authority.loadActor(caller, 'roles:read');
    const docs = await this.prisma.role.findMany({
      where: { orgId: actor.orgId, kind: 'custom' },
      orderBy: { name: 'asc' },
    });
    const counts = await this.userCounts(
      actor.orgId,
      docs.map((d) => d.id),
    );
    const canWrite = actor.legacyPermissions.has('roles:write');
    const mayCreate = canWrite && actor.grants.has('roles.create');
    return {
      registryVersion: REGISTRY_VERSION,
      items: docs.map((d) =>
        this.toItem(this.asDoc(d), counts.get(d.id) ?? 0, actor),
      ),
      delegableGrants: normalizeGrants([...actor.grants]),
      canCreate: mayCreate,
      createBlockedReason: !canWrite
        ? 'You do not have permission to create roles.'
        : actor.grants.size === 0
          ? 'Your own role has no configured permissions to delegate, so you cannot create roles yet. An Owner can configure them under Roles & Permissions → Admin.'
          : !actor.grants.has('roles.create')
            ? 'Your role is not allowed to create roles. An Owner can grant “Create roles” to it under Roles & Permissions.'
            : null,
    };
  }

  async create(caller: Caller, input: unknown): Promise<CustomRoleItem> {
    const actor = await this.authority.loadActor(caller, 'roles:write');
    if (!actor.grants.has('roles.create')) {
      throw new ForbiddenException('Your role is not allowed to create roles.');
    }
    const clean = this.validate(input);
    this.assertCanDelegate(actor, clean.grants);
    await this.assertNameFree(actor.orgId, clean.name);

    let createdId: string;
    try {
      const doc = await this.prisma.role.create({
        data: {
          orgId: actor.orgId,
          name: clean.name,
          nameKey: clean.name.toLowerCase(),
          description: clean.description,
          permissions: [],
          kind: 'custom',
          grants: clean.grants,
          version: 1,
          createdBy: actor.userId,
          updatedBy: actor.userId,
        },
      });
      createdId = doc.id;
      await this.audit.record({
        orgId: actor.orgId,
        action: 'role.create',
        actorId: actor.userId,
        targetRoleId: doc.id,
        detail: { name: clean.name, grants: clean.grants },
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new ConflictException('A role with this name already exists.');
      }
      throw err;
    }
    return this.reload(actor, createdId);
  }

  async update(
    caller: Caller,
    roleId: string,
    input: unknown,
    expectedVersion: unknown,
  ): Promise<CustomRoleItem> {
    const actor = await this.authority.loadActor(caller, 'roles:write');
    if (
      typeof expectedVersion !== 'number' ||
      !Number.isInteger(expectedVersion) ||
      expectedVersion < 1
    ) {
      throw new BadRequestException('Invalid expectedVersion');
    }
    const existing = await this.loadCustom(actor, roleId);
    const clean = this.validate(input);

    const reason = this.blockedReason(actor, existing, 'roles.update');
    if (reason) throw new ForbiddenException(reason);

    this.assertCanDelegate(
      actor,
      symmetricDifference(existing.grants ?? [], clean.grants),
    );
    if (clean.name.toLowerCase() !== existing.name.toLowerCase()) {
      await this.assertNameFree(actor.orgId, clean.name, existing.id);
    }

    try {
      const result = await this.prisma.role.updateMany({
        where: {
          id: existing.id,
          orgId: actor.orgId,
          kind: 'custom',
          version: expectedVersion,
        },
        data: {
          name: clean.name,
          nameKey: clean.name.toLowerCase(),
          description: clean.description,
          grants: clean.grants,
          updatedBy: actor.userId,
          version: { increment: 1 },
        },
      });
      if (result.count === 0) {
        throw new ConflictException(
          'This role changed since you loaded it. Reload and try again.',
        );
      }
    } catch (err) {
      if (err instanceof ConflictException) throw err;
      if (isUniqueViolation(err)) {
        throw new ConflictException('A role with this name already exists.');
      }
      throw err;
    }

    await this.audit.record({
      orgId: actor.orgId,
      action: 'role.update',
      actorId: actor.userId,
      targetRoleId: existing.id,
      detail: {
        fromName: existing.name,
        toName: clean.name,
        fromGrants: existing.grants ?? [],
        toGrants: clean.grants,
      },
    });
    return this.reload(actor, existing.id);
  }

  async remove(caller: Caller, roleId: string): Promise<{ deleted: true }> {
    const actor = await this.authority.loadActor(caller, 'roles:write');
    const existing = await this.loadCustom(actor, roleId);

    const authorityReason = this.blockedReason(actor, existing, 'roles.delete');
    if (authorityReason) throw new ForbiddenException(authorityReason);

    const assigned = await this.countAssigned(actor.orgId, existing.id);
    if (assigned > 0) {
      throw new ConflictException(this.assignedMessage(assigned));
    }

    const deleted = await this.prisma.$transaction(async (tx) => {
      const row = await tx.role.deleteMany({
        where: { id: existing.id, orgId: actor.orgId, kind: 'custom' },
      });
      if (row.count === 0) return null;
      const late = await tx.user.count({
        where: { orgId: actor.orgId, roleId: existing.id },
      });
      if (late > 0) {
        throw new ConflictException(this.assignedMessage(late));
      }
      return existing;
    });

    if (!deleted) throw new NotFoundException('Role not found');

    await this.audit.record({
      orgId: actor.orgId,
      action: 'role.delete',
      actorId: actor.userId,
      targetRoleId: deleted.id,
      detail: { name: deleted.name, grants: deleted.grants ?? [] },
    });
    return { deleted: true };
  }

  private assignedMessage(n: number): string {
    return `This role is still assigned to ${n} ${
      n === 1 ? 'user' : 'users'
    }. Reassign them before deleting it.`;
  }

  private countAssigned(orgId: string, roleId: string) {
    return this.prisma.user.count({ where: { orgId, roleId } });
  }

  private async userCounts(
    orgId: string,
    roleIds: string[],
  ): Promise<Map<string, number>> {
    if (roleIds.length === 0) return new Map();
    const rows = await this.prisma.user.groupBy({
      by: ['roleId'],
      where: { orgId, roleId: { in: roleIds } },
      _count: { _all: true },
    });
    return new Map(rows.map((r) => [r.roleId, r._count._all]));
  }

  private async loadCustom(actor: Actor, roleId: string): Promise<CustomRoleDoc> {
    if (!isDbId(roleId)) {
      throw new BadRequestException('Invalid role id');
    }
    const doc = await this.prisma.role.findFirst({
      where: { id: roleId, orgId: actor.orgId },
    });
    if (!doc) throw new NotFoundException('Role not found');
    if (doc.kind !== 'custom') {
      throw new ForbiddenException(
        'System roles are protected and cannot be changed or deleted here.',
      );
    }
    return this.asDoc(doc);
  }

  private async reload(actor: Actor, id: string) {
    const doc = await this.prisma.role.findFirst({
      where: { id, orgId: actor.orgId, kind: 'custom' },
    });
    if (!doc) throw new NotFoundException('Role not found');
    const n = await this.countAssigned(actor.orgId, doc.id);
    return this.toItem(this.asDoc(doc), n, actor);
  }

  private asDoc(row: {
    id: string;
    orgId: string;
    name: string;
    description: string | null;
    grants: string[];
    version: number | null;
    kind: string | null;
    permissions: string[];
    createdAt: Date;
    updatedAt: Date;
  }): CustomRoleDoc {
    return {
      id: row.id,
      orgId: row.orgId,
      name: row.name,
      description: row.description,
      grants: row.grants,
      version: row.version ?? 1,
      kind: row.kind,
      permissions: row.permissions,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  private blockedReason(
    actor: Actor,
    d: CustomRoleDoc,
    needed: 'roles.update' | 'roles.delete',
  ): string | null {
    if (!actor.legacyPermissions.has('roles:write')) {
      return 'You do not have permission to edit roles.';
    }
    if (!actor.grants.has(needed)) {
      return needed === 'roles.update'
        ? 'Your role is not allowed to edit roles.'
        : 'Your role is not allowed to delete roles.';
    }
    if (d.id === actor.roleId) {
      return 'You hold this role, so it cannot be changed from your own account.';
    }
    if (!isSubset(d.grants ?? [], actor.grants)) {
      return 'This role includes permissions beyond your own, so you cannot manage it.';
    }
    return null;
  }

  private assertCanDelegate(actor: Actor, grants: string[]) {
    const beyond = grants.filter((g) => !actor.grants.has(g));
    if (beyond.length > 0) {
      throw new ForbiddenException(
        `You cannot delegate permissions you do not hold: ${beyond.join(', ')}`,
      );
    }
  }

  private async assertNameFree(
    orgId: string,
    name: string,
    exceptId?: string,
  ) {
    if (RESERVED_NAMES.has(name.toLowerCase()) || isOwnerRole({ name })) {
      throw new BadRequestException(
        'This name is reserved for a system role. Choose a different name.',
      );
    }
    const clash = await this.prisma.role.findFirst({
      where: {
        orgId,
        name: { equals: name, mode: 'insensitive' },
        ...(exceptId ? { NOT: { id: exceptId } } : {}),
      },
      select: { id: true },
    });
    if (clash) {
      throw new ConflictException('A role with this name already exists.');
    }
  }

  private validate(input: unknown): CleanInput {
    const body = (input ?? {}) as Record<string, unknown>;
    const errors: string[] = [];

    const name =
      typeof body.name === 'string' ? normalizeRoleName(body.name) : '';
    if (name.length < CUSTOM_ROLE_NAME_MIN) {
      errors.push(
        `Role name must be at least ${CUSTOM_ROLE_NAME_MIN} characters`,
      );
    } else if (name.length > CUSTOM_ROLE_NAME_MAX) {
      errors.push(
        `Role name must be at most ${CUSTOM_ROLE_NAME_MAX} characters`,
      );
    } else if (!CUSTOM_ROLE_NAME_PATTERN.test(name)) {
      errors.push(
        "Role name may contain letters, numbers, spaces and - _ & . ' / ( ) only",
      );
    }

    const description =
      typeof body.description === 'string' ? body.description.trim() : '';
    if (description.length === 0) errors.push('Description is required');
    else if (description.length > CUSTOM_ROLE_DESCRIPTION_MAX) {
      errors.push(
        `Description must be at most ${CUSTOM_ROLE_DESCRIPTION_MAX} characters`,
      );
    }

    const grants = body.grants;
    if (!Array.isArray(grants) || !grants.every(isGrantKey)) {
      throw new BadRequestException('Unknown or malformed permission key');
    }
    if (new Set(grants).size !== grants.length) {
      throw new BadRequestException('Duplicate permission keys');
    }
    if (grants.length === 0) errors.push('Select at least one permission');

    if (errors.length > 0) throw new BadRequestException(errors);
    return { name, description, grants: normalizeGrants(grants) };
  }

  private toItem(
    d: CustomRoleDoc,
    userCount: number,
    actor: Actor,
  ): CustomRoleItem {
    const editBlockedReason = this.blockedReason(actor, d, 'roles.update');
    const deleteBlockedReason =
      this.blockedReason(actor, d, 'roles.delete') ??
      (userCount > 0 ? this.assignedMessage(userCount) : null);
    return {
      id: d.id,
      name: d.name,
      description: d.description ?? '',
      grants: normalizeGrants(d.grants ?? []),
      version: d.version ?? 1,
      userCount,
      createdAt: (d.createdAt ?? new Date()).toISOString(),
      updatedAt: (d.updatedAt ?? new Date()).toISOString(),
      editable: editBlockedReason === null,
      editBlockedReason,
      deletable: deleteBlockedReason === null,
      deleteBlockedReason,
    };
  }
}