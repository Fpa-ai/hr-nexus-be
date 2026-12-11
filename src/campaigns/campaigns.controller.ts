import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import {
  PermissionsGuard,
  RequirePermissions,
} from '../auth/permissions.guard';
import { AuthService } from '../auth/auth.service';
import { CampaignsService } from './campaigns.service';
import { DraftMasterPromptDto, DraftStepNameDto } from './dto/campaign-ai.dto';
import {
  CreateCampaignDto,
  LaunchCampaignDto,
  UpdateCampaignDto,
} from './dto/campaign.dto';

type AuthedRequest = Request & {
  user: { userId: string; orgId: string; roleId: string; permissions: string[] };
};

@Controller('campaigns')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class CampaignsController {
  constructor(
    private readonly campaigns: CampaignsService,
    private readonly auth: AuthService,
  ) {}

  @Get()
  @RequirePermissions('campaigns:read')
  list(@Req() req: AuthedRequest) {
    return this.campaigns.list(req.user.orgId);
  }

  @Post()
  @RequirePermissions('campaigns:write')
  async create(@Req() req: AuthedRequest, @Body() dto: CreateCampaignDto) {
    const me = await this.auth.me(req.user.userId);
    return this.campaigns.create(
      { userId: me.id, orgId: me.orgId, name: me.name },
      dto,
    );
  }

  /** Turns a plain-language description into a structured Master Prompt (and a Step 1 name). */
  @Post('ai/master-prompt')
  @RequirePermissions('campaigns:write', 'ai:use')
  draftMasterPrompt(@Req() req: AuthedRequest, @Body() dto: DraftMasterPromptDto) {
    return this.campaigns.draftMasterPrompt(
      { orgId: req.user.orgId, roleId: req.user.roleId },
      dto,
    );
  }

  /** Proposes a single Step 1 session name from the Master Prompt / objective. */
  @Post('ai/step-name')
  @RequirePermissions('campaigns:write', 'ai:use')
  draftStepName(@Req() req: AuthedRequest, @Body() dto: DraftStepNameDto) {
    return this.campaigns.draftStepName(
      { orgId: req.user.orgId, roleId: req.user.roleId },
      dto,
    );
  }

  @Get(':id')
  @RequirePermissions('campaigns:read')
  getOne(@Req() req: AuthedRequest, @Param('id') id: string) {
    return this.campaigns.getOne(req.user.orgId, id);
  }

  @Patch(':id')
  @RequirePermissions('campaigns:write')
  update(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
    @Body() dto: UpdateCampaignDto,
  ) {
    return this.campaigns.update(req.user.orgId, id, dto);
  }

  /** Drafts Step 1 of a linked program from its Master Prompt. Needs AI access as well as write access. */
  @Post(':id/generate-step-1')
  @RequirePermissions('campaigns:write', 'ai:use')
  generateStep1(@Req() req: AuthedRequest, @Param('id') id: string) {
    return this.campaigns.generateStep1(
      { orgId: req.user.orgId, roleId: req.user.roleId },
      id,
    );
  }

  @Post(':id/launch')
  @RequirePermissions('campaigns:write')
  launch(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
    @Body() dto: LaunchCampaignDto,
  ) {
    return this.campaigns.launch(req.user.orgId, id, dto);
  }
}
