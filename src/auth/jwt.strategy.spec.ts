import { UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtStrategy, type JwtPayload } from './jwt.strategy';

/**
 * The JWT only proves WHO the caller is. JwtStrategy.validate re-reads the user and their role
 * (scoped to the user's org) from the database on every request, so a role change, a permission
 * backfill (e.g. migrate:kb-permissions) or a deleted user takes effect immediately — nothing is
 * taken from the permissions embedded in the token.
 */
const lean = <T>(value: T) => ({ lean: () => Promise.resolve(value) });

function makeStrategy(user: unknown, role: unknown) {
  const config = {
    get: jest.fn().mockReturnValue('dev-access-secret-change-me'),
  } as unknown as ConfigService;
  const users = { findById: jest.fn().mockReturnValue(lean(user)) };
  const roles = { findOne: jest.fn().mockReturnValue(lean(role)) };
  const strategy = new JwtStrategy(config, users as never, roles as never);
  return { strategy, users, roles };
}

const payload: JwtPayload = {
  sub: 'user-1',
  orgId: 'stale-org',
  roleId: 'stale-role',
  permissions: ['org:write'], // stale claim that must be ignored
};

describe('JwtStrategy.validate — identity from the token, authority from the database', () => {
  it("returns the role's CURRENT permissions and ignores the token's embedded claims", async () => {
    const { strategy, users, roles } = makeStrategy(
      { _id: 'user-1', orgId: 'org-1', roleId: 'role-1' },
      { permissions: ['sessions:read', 'kb:read'] },
    );

    await expect(strategy.validate(payload)).resolves.toEqual({
      userId: 'user-1',
      orgId: 'org-1',
      roleId: 'role-1',
      permissions: ['sessions:read', 'kb:read'],
    });
    expect(users.findById).toHaveBeenCalledWith('user-1');
    // The role lookup is scoped to the user's own org, never the token's orgId.
    expect(roles.findOne).toHaveBeenCalledWith({ _id: 'role-1', orgId: 'org-1' });
  });

  it('picks up a permission granted after the token was issued (no re-login needed)', async () => {
    const { strategy } = makeStrategy(
      { _id: 'user-1', orgId: 'org-1', roleId: 'role-1' },
      { permissions: ['kb:read'] },
    );
    const result = await strategy.validate({ ...payload, permissions: [] });
    expect(result.permissions).toEqual(['kb:read']);
  });

  it('derives a custom role\'s access only from exact-mapped grants', async () => {
    const { strategy } = makeStrategy(
      { _id: 'user-1', orgId: 'org-1', roleId: 'role-1' },
      { kind: 'custom', permissions: ['org:write'], grants: ['ai.use', 'sessions.create'] },
    );
    const result = await strategy.validate(payload);
    expect(result.permissions).toEqual(['ai:use']);
  });

  it('rejects a token whose user no longer exists', async () => {
    const { strategy } = makeStrategy(null, null);
    await expect(strategy.validate(payload)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('rejects a user whose role is missing or belongs to another org', async () => {
    const { strategy } = makeStrategy({ _id: 'user-1', orgId: 'org-1', roleId: 'role-1' }, null);
    await expect(strategy.validate(payload)).rejects.toBeInstanceOf(UnauthorizedException);
  });
});
