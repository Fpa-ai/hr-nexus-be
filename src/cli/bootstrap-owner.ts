/**
 * Operator CLI: make an existing user the first Owner of an organization.
 *
 *   npm run rbac:bootstrap-owner -- --org <slug> --email <email> --confirm
 *   node dist/cli/bootstrap-owner.js --org <slug> --email <email> --confirm   (built image)
 *
 * Connects with DATABASE_URL. See docs/rbac-owner-bootstrap.md.
 */
import { userInfo, hostname } from 'node:os';
import { PrismaClient } from '@prisma/client';
import {
  BootstrapError,
  bootstrapOwner,
} from '../roles/owner-bootstrap';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main() {
  const orgSlug = arg('org');
  const email = arg('email');
  if (!orgSlug || !email || !process.argv.includes('--confirm')) {
    console.error(
      'Usage: bootstrap-owner --org <slug> --email <email> --confirm\n' +
        'Makes <email> the first Owner of the organization. Refuses if an Owner already exists.',
    );
    process.exit(2);
  }
  if (!process.env.DATABASE_URL) {
    console.error('DATABASE_URL is not set.');
    process.exit(2);
  }

  const prisma = new PrismaClient();
  try {
    const result = await bootstrapOwner(
      { prisma },
      { orgSlug, email, operator: `${userInfo().username}@${hostname()}` },
    );
    console.log(
      `Done. ${email} is now the Owner of "${orgSlug}" (user ${result.userId}, role ${result.roleId}).\n` +
        'They must sign out and back in for the new permissions to apply.',
    );
  } catch (err) {
    console.error(
      err instanceof BootstrapError ? `Refused: ${err.message}` : err,
    );
    process.exitCode = 1;
  } finally {
    await prisma.$disconnect();
  }
}

void main();