/**
 * The dev-fixture roles use the SAME permission sets as the application seed
 * (role-permission-sets.ts, the single source of truth also used by SeedService and the
 * kb:* backfill). They were previously a second, divergent copy (Admin = Owner set with no kb:*,
 * Employee without ai:use), so fixture users behaved differently from seeded ones.
 */
export { ADMIN_PERMS, ANALYST_PERMS, EMPLOYEE_PERMS } from './role-permission-sets';
