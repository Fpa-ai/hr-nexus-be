import { Body, Controller, Get, Param, Post, Req, UseGuards } from '@nestjs/common';
import { IsMongoId, IsOptional } from 'class-validator';
import type { Request } from 'express';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { PermissionsGuard, RequirePermissions } from '../auth/permissions.guard';
import { ReportsService } from './reports.service';

type AuthedRequest = Request & { user: { userId: string; orgId: string } };

class GenerateReportDto {
  /** Optional override of the session's report template (a system template or the org's own). */
  @IsOptional()
  @IsMongoId()
  reportTemplateId?: string;
}

@Controller('sessions')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class ReportsController {
  constructor(private readonly reports: ReportsService) {}

  /**
   * Generate (or regenerate) the findings for a completed survey. Creating a stored report needs
   * write access to sessions, and the caller must be able to read the result.
   */
  @Post(':id/generate-report')
  @RequirePermissions('sessions:write', 'reports:read')
  generate(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
    @Body() dto: GenerateReportDto,
  ) {
    return this.reports.generate(
      { userId: req.user.userId, orgId: req.user.orgId },
      id,
      { reportTemplateId: dto?.reportTemplateId ?? null },
    );
  }

  /** The stored report for the session (404 until one has been generated). */
  @Get(':id/report')
  @RequirePermissions('reports:read')
  get(@Req() req: AuthedRequest, @Param('id') id: string) {
    return this.reports.getForSession(req.user.orgId, id);
  }
}
