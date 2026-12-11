/**
 * Development-only: create one test account per built-in role in "rbac-dev" org.
 *
 *   DEV_TEST_PASSWORD='<at least 12 chars>' npm run seed:dev-users
 */
import { randomBytes } from 'node:crypto';
import { hostname, userInfo } from 'node:os';
import { PrismaClient } from '@prisma/client';
import {
  DEV_ORG,
  DEV_USERS,
  assertSafeEnvironment,
  seedDevFixtures,
} from '../seed/dev-fixtures';

async function main() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error('DATABASE_URL is not set.');
    process.exit(2);
  }
  try {
    assertSafeEnvironment(
      process.env,
      databaseUrl,
      process.argv.includes('--allow-remote'),
    );
  } catch (err) {
    console.error(`Refused: ${(err as Error).message}`);
    process.exit(2);
  }

  const supplied = process.env.DEV_TEST_PASSWORD;
  const password = supplied ?? randomBytes(12).toString('base64url');

  const prisma = new PrismaClient();
  try {
    const results = await seedDevFixtures(
      { prisma },
      {
        password,
        resetPasswords: process.argv.includes('--reset-passwords'),
        operator: `${userInfo().username}@${hostname()}`,
      },
    );
    console.log(`Organization "${DEV_ORG.slug}" ready. Test accounts:`);
    for (const r of results) {
      const flags = [
        r.created ? 'created' : 'existed',
        r.passwordReset ? 'password reset' : null,
      ]
        .filter(Boolean)
        .join(', ');
      console.log(`  ${r.email} (${r.role}) — ${flags}`);
    }
    if (!supplied) {
      console.log(`\nGenerated DEV_TEST_PASSWORD (save it): ${password}`);
    }
  } finally {
    await prisma.$disconnect();
  }
}

void main();