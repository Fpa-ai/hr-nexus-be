import { Prisma, type PrismaClient } from '@prisma/client';
import { OWNER_LEGACY_PERMISSIONS, OWNER_ROLE_NAME } from './owner-role';

export interface BootstrapDeps {
  prisma: PrismaClient;
}

export interface BootstrapInput {
  orgSlug: string;
  email: string;
  /** Who is running this, for the audit trail (the OS account of the operator). */
  operator: string;
}

export class BootstrapError extends Error {}

/**
 * Makes one existing user the Owner of an organization that has none.
 *
 * Operator-only: direct database access, not exposed over HTTP.
 */
export async function bootstrapOwner(
  deps: BootstrapDeps,
  input: BootstrapInput,
): Promise<{ orgId: string; userId: string; roleId: string }> {
  const slug = input.orgSlug.trim();
  const email = input.email.trim().toLowerCase();
  if (!slug || !email)
    throw new BootstrapError('Organization slug and email are required.');

  const org = await deps.prisma.organization.findFirst({ where: { slug } });
  if (!org) throw new BootstrapError(`No organization with slug "${slug}".`);
  const orgId = org.id;

  const user = await deps.prisma.user.findFirst({ where: { email, orgId } });
  if (!user) {
    throw new BootstrapError(`No user "${email}" in organization "${slug}".`);
  }

  const lookalike = await deps.prisma.role.findFirst({
    where: { orgId, name: OWNER_ROLE_NAME, NOT: { kind: 'owner' } },
  });
  if (lookalike) {
    throw new BootstrapError(
      `A role named "${OWNER_ROLE_NAME}" already exists in "${slug}" but is not a system Owner role. ` +
        'Resolve it manually; it will not be converted automatically.',
    );
  }

  const existingOwner = await deps.prisma.role.findFirst({
    where: { orgId, kind: 'owner' },
  });
  let ownerRoleId: string;
  if (existingOwner) {
    ownerRoleId = existingOwner.id;
    const holders = await deps.prisma.user.count({
      where: { orgId, roleId: ownerRoleId },
    });
    if (holders > 0) {
      throw new BootstrapError(
        `Organization "${slug}" already has an Owner. Bootstrap only creates the first Owner.`,
      );
    }
  } else {
    try {
      const created = await deps.prisma.role.create({
        data: {
          orgId,
          name: OWNER_ROLE_NAME,
          kind: 'owner',
          permissions: OWNER_LEGACY_PERMISSIONS,
        },
      });
      ownerRoleId = created.id;
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        throw new BootstrapError(
          'The Owner role was created concurrently. Re-run to check the state.',
        );
      }
      throw err;
    }
  }

  const previousRoleId = user.roleId;
  const moved = await deps.prisma.user.updateMany({
    where: { id: user.id, orgId, roleId: previousRoleId },
    data: { roleId: ownerRoleId },
  });
  if (moved.count !== 1) {
    throw new BootstrapError(
      'The user changed while bootstrapping. Re-run to check the state.',
    );
  }

  const holders = await deps.prisma.user.count({
    where: { orgId, roleId: ownerRoleId },
  });
  if (holders !== 1) {
    await deps.prisma.user.updateMany({
      where: { id: user.id, orgId, roleId: ownerRoleId },
      data: { roleId: previousRoleId },
    });
    throw new BootstrapError(
      'Another bootstrap ran at the same time; this one was rolled back.',
    );
  }

  const previous = await deps.prisma.role.findFirst({
    where: { id: previousRoleId, orgId },
  });
  await deps.prisma.rbacAuditEvent.create({
    data: {
      orgId,
      action: 'owner.bootstrap',
      actorKind: 'operator',
      actorLabel: input.operator,
      targetUserId: user.id,
      targetRoleId: ownerRoleId,
      detail: {
        email,
        previousRoleId,
        previousRoleName: previous?.name ?? null,
      },
    },
  });

  return { orgId, userId: user.id, roleId: ownerRoleId };
}