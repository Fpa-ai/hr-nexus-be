import { Module } from '@nestjs/common';
import { AuditService } from './audit.service';
import { CustomRolesService } from './custom-roles.service';
import { RoleAuthorityService } from './role-authority.service';
import { RoleProfilesService } from './role-profiles.service';
import { RolesController } from './roles.controller';
import { RolesService } from './roles.service';

@Module({
  controllers: [RolesController],
  providers: [
    RolesService,
    RoleProfilesService,
    RoleAuthorityService,
    CustomRolesService,
    AuditService,
  ],
  exports: [RolesService, RoleAuthorityService, AuditService],
})
export class RolesModule {}