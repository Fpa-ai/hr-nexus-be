import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsEnum,
  IsIn,
  IsInt,
  IsISO8601,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { applyDecorators } from '@nestjs/common';
import type {
  CampaignCadence,
  CampaignRecurringMode,
  CampaignType,
  SessionStatus,
  SessionType,
} from '@pulsefeedback/shared';

/** The only cadences a recurring campaign can use. Mirrors CampaignCadence in the shared types. */
export const CAMPAIGN_CADENCES: readonly CampaignCadence[] = ['weekly', 'monthly', 'quarterly'];

/**
 * A launch-window bound must be a full ISO-8601 date-time WITH a zone designator ("Z" or "+05:30").
 * A date-only or zone-less value would be read in the server's local zone, which is how launch
 * windows end up hours off. null/undefined stay allowed (the field is optional).
 */
function IsZonedDateTime() {
  const message = '$property must be an ISO-8601 date-time with a timezone, e.g. 2026-01-31T09:00:00Z';
  return applyDecorators(
    IsOptional(),
    IsISO8601({ strict: true }, { message }),
    Matches(/T.*(Z|[+-]\d{2}:?\d{2})$/i, { message }),
  );
}

export class LinkedSequenceStepDto {
  @IsOptional()
  @IsString()
  id?: string;

  @IsString()
  @MaxLength(200)
  title!: string;

  @IsOptional()
  @IsInt()
  order?: number;
}

export class CreateCampaignDto {
  @IsString()
  @MaxLength(200)
  title!: string;

  @IsEnum(['recurring', 'linked', 'independent'])
  type!: CampaignType;

  @IsString()
  @IsNotEmpty()
  @MaxLength(1000)
  objective!: string;

  @IsOptional()
  @IsString()
  @MaxLength(4000)
  background?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  targetAudience?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  intendedDecision?: string | null;

  /** Required (weekly | monthly | quarterly) when type is recurring; ignored for other types. */
  @IsOptional()
  @IsIn(CAMPAIGN_CADENCES)
  cadence?: CampaignCadence | null;

  /** Required when type is recurring; ignored for other types. */
  @IsZonedDateTime()
  recurrenceEndAt?: string | null;

  @IsOptional()
  @IsEnum(['unlinked', 'linked'])
  recurringMode?: CampaignRecurringMode | null;

  @IsOptional()
  @IsString()
  @MaxLength(4000)
  masterPrompt?: string | null;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => LinkedSequenceStepDto)
  linkedSequence?: LinkedSequenceStepDto[];

  @IsOptional()
  @IsString()
  sessionTemplateId?: string | null;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(12)
  sessionCount?: number;

  /** Independent only: one name per child session, in order. Must match sessionCount. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(12)
  @IsString({ each: true })
  @MaxLength(200, { each: true })
  sessionTitles?: string[];

  @IsOptional()
  @IsEnum(['one_on_one', 'survey'])
  sessionType?: SessionType;

  @IsZonedDateTime()
  startAt?: string | null;

  @IsZonedDateTime()
  endAt?: string | null;
}

export class UpdateCampaignDto {
  @IsOptional()
  @IsString()
  @MaxLength(200)
  title?: string;

  /** Recurring campaigns only. Cannot be cleared (null) on a recurring campaign. */
  @IsOptional()
  @IsIn(CAMPAIGN_CADENCES)
  cadence?: CampaignCadence | null;

  /** Recurring campaigns only. Cannot be cleared (null) on a recurring campaign. */
  @IsZonedDateTime()
  recurrenceEndAt?: string | null;

  @IsOptional()
  @IsEnum(['unlinked', 'linked'])
  recurringMode?: CampaignRecurringMode | null;

  @IsOptional()
  @IsString()
  @MaxLength(4000)
  masterPrompt?: string | null;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => LinkedSequenceStepDto)
  linkedSequence?: LinkedSequenceStepDto[];

  @IsZonedDateTime()
  startAt?: string | null;

  @IsZonedDateTime()
  endAt?: string | null;

  @IsOptional()
  @IsEnum(['draft', 'scheduled', 'ongoing', 'completed', 'archived'])
  status?: SessionStatus;

  @IsOptional()
  @IsString()
  sessionTemplateId?: string | null;
}

export class LaunchCampaignDto {
  @IsZonedDateTime()
  startAt?: string | null;

  @IsZonedDateTime()
  endAt?: string | null;
}
