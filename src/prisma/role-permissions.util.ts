import type { Role } from '@prisma/client';
import type { RoleForPermissions } from '../auth/effective-permissions';

export function roleForPermissions(role: Role): RoleForPermissions {
  return {
    kind:
      role.kind === 'custom' || role.kind === 'owner' ? role.kind : undefined,
    permissions: role.permissions,
    grants: role.grants,
  };
}