/** Primary keys are Prisma cuid() strings (fresh Postgres DB). */
const DB_ID = /^c[a-z0-9]{20,30}$/i;

export function isDbId(id: string): boolean {
  return DB_ID.test(id);
}