import {
  IsEnum,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';
import type { SessionType } from '@pulsefeedback/shared';

/** POST /campaigns/ai/master-prompt */
export class DraftMasterPromptDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(4000)
  description!: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  title?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  objective?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  targetAudience?: string | null;

  /** Refinement: the brief as it stands. */
  @IsOptional()
  @IsString()
  @MaxLength(4000)
  currentPrompt?: string | null;

  /** Refinement: what to change. */
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  instruction?: string | null;

  /** Only used to word the suggested Step 1 name (survey vs 1:1). */
  @IsOptional()
  @IsEnum(['one_on_one', 'survey'])
  sessionType?: SessionType;
}

/** POST /campaigns/ai/step-name */
export class DraftStepNameDto {
  @IsOptional()
  @IsString()
  @MaxLength(4000)
  masterPrompt?: string | null;

  /** The plain-language goal, used when no Master Prompt exists yet. */
  @IsOptional()
  @IsString()
  @MaxLength(4000)
  description?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  title?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  objective?: string | null;

  /** The name currently in the box, so a regeneration differs from it. */
  @IsOptional()
  @IsString()
  @MaxLength(200)
  previousName?: string | null;

  @IsOptional()
  @IsEnum(['one_on_one', 'survey'])
  sessionType?: SessionType;
}
