import * as bcrypt from 'bcryptjs';
import type { PrismaClient } from '@prisma/client';
import { BootstrapError, bootstrapOwner } from '../roles/owner-bootstrap';
import { ADMIN_PERMS, ANALYST_PERMS, EMPLOYEE_PERMS } from './system-roles';

export const DEV_ORG = { slug: 'rbac-dev', name: 'RBAC Dev Test Org' };
export const DEV_EMAIL_DOMAIN = 'rbac-dev.local';

export const DEV_USERS = [
  { key: 'owner', name: 'Test Owner', role: 'Owner' },
  { key: 'admin', name: 'Test Admin', role: 'Admin' },
  { key: 'analyst', name: 'Test Analyst', role: 'Analyst' },
  { key: 'employee', name: 'Test Employee', role: 'Employee' },
  { key: 'custom', name: 'Test Custom Role User', role: 'Employee' },
].map((u) => ({ ...u, email: `${u.key}.test@${DEV_EMAIL_DOMAIN}` }));

const SAFE_HOSTS = new Set(['localhost', '127.0.0.1', '::1', 'postgres']);

/** Throws unless this looks like a local development environment. */
export function assertSafeEnvironment(
  env: Record<string, string | undefined>,
  databaseUrl: string,
  allowRemote = false,
): void {
  if (env.NODE_ENV === 'production') {
    throw new Error('Refusing to create test users: NODE_ENV=production.');
  }
  if (allowRemote) return;
  let host = '';
  try {
    host = new URL(databaseUrl).hostname;
  } catch {
    throw new Error('DATABASE_URL is not a valid URI.');
  }
  if (!SAFE_HOSTS.has(host) && !host.endsWith('.neon.tech')) {
    throw new Error(
      `Refusing to create test users on non-local database host "${host}". ` +
        'Pass --allow-remote only for a non-production database you own.',
    );
  }
}

export interface FixtureDeps {
  prisma: PrismaClient;
}

export interface FixtureResult {
  email: string;
  role: string;
  created: boolean;
  passwordReset: boolean;
}

export async function seedDevFixtures(
  deps: FixtureDeps,
  opts: { password: string; resetPasswords?: boolean; operator: string },
): Promise<FixtureResult[]> {
  if (opts.password.length < 12) {
    throw new Error('The test password must be at least 12 characters.');
  }
  let org = await deps.prisma.organization.findFirst({
    where: { slug: DEV_ORG.slug },
  });
  if (!org) {
    org = await deps.prisma.organization.create({ data: DEV_ORG });
  }

  const roleIds: Record<string, string> = {};
  for (const [name, permissions] of [
    ['Admin', ADMIN_PERMS],
    ['Analyst', ANALYST_PERMS],
    ['Employee', EMPLOYEE_PERMS],
  ] as const) {
    const role = await deps.prisma.role.upsert({
      where: { orgId_name: { orgId: org.id, name } },
      create: { orgId: org.id, name, permissions: [...permissions] },
      update: {},
    });
    roleIds[name] = role.id;
  }

  const hash = await bcrypt.hash(opts.password, 10);
  const results: FixtureResult[] = [];
  for (const u of DEV_USERS) {
    const existing = await deps.prisma.user.findFirst({ where: { email: u.email } });
    if (existing && existing.orgId !== org.id) {
      throw new Error(
        `${u.email} exists in another organization; refusing to touch it.`,
      );
    }
    let created = false;
    let passwordReset = false;
    if (!existing) {
      await deps.prisma.user.create({
        data: {
          orgId: org.id,
          email: u.email,
          name: u.name,
          passwordHash: hash,
          roleId: roleIds[u.role === 'Owner' ? 'Admin' : u.role],
          locale: 'en',
        },
      });
      created = true;
    } else if (opts.resetPasswords) {
      await deps.prisma.user.update({
        where: { id: existing.id },
        data: { passwordHash: hash },
      });
      passwordReset = true;
    }
    results.push({ email: u.email, role: u.role, created, passwordReset });
  }

  const ownerEmail = DEV_USERS[0].email;
  try {
    await bootstrapOwner(deps, {
      orgSlug: DEV_ORG.slug,
      email: ownerEmail,
      operator: opts.operator,
    });
  } catch (err) {
    if (
      !(err instanceof BootstrapError) ||
      !/already has an Owner/.test(err.message)
    ) {
      throw err;
    }
    const ownerRole = await deps.prisma.role.findFirst({
      where: { orgId: org.id, kind: 'owner' },
    });
    const holder = await deps.prisma.user.findFirst({
      where: { orgId: org.id, roleId: ownerRole?.id },
    });
    if (holder?.email !== ownerEmail) {
      throw new Error(
        `The ${DEV_ORG.slug} organization has a different Owner (${holder?.email}).`,
      );
    }
  }
  return results;
}