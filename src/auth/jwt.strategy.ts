import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import type { PermissionKey } from '@pulsefeedback/shared';
import { PrismaService } from '../prisma/prisma.service';
import { roleForPermissions } from '../prisma/role-permissions.util';
import { effectivePermissions } from './effective-permissions';

export type JwtPayload = {
  sub: string;
  orgId: string;
  roleId: string;
  permissions: PermissionKey[];
};

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(
    config: ConfigService,
    private readonly prisma: PrismaService,
  ) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: config.get<string>(
        'JWT_ACCESS_SECRET',
        'dev-access-secret-change-me',
      ),
    });
  }

  /**
   * The token only proves WHO the caller is. Organization, role and permissions are re-read from
   * the database on every request, so a demoted, re-assigned or deleted user loses access
   * immediately instead of keeping the permissions baked into an 8-hour token.
   */
  async validate(payload: JwtPayload) {
    const user = await this.prisma.user.findFirst({
      where: { id: payload.sub, orgId: payload.orgId },
    });
    if (!user) throw new UnauthorizedException();
    const role = await this.prisma.role.findFirst({
      where: { id: user.roleId, orgId: user.orgId },
    });
    if (!role) throw new UnauthorizedException();
    return {
      userId: user.id,
      orgId: user.orgId,
      roleId: user.roleId,
      permissions: effectivePermissions(roleForPermissions(role)),
    };
  }
}