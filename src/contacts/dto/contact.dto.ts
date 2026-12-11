import { Transform } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsEmail,
  IsEnum,
  IsIn,
  IsInt,
  IsMongoId,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsTimeZone,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateBy,
  ValidateIf,
} from 'class-validator';
import {
  CONTACT_GENDERS,
  CONTACT_LANGUAGES,
  IANA_TIMEZONE_PATTERN,
  isValidDateOfBirth,
  type ContactGender,
  type ContactLanguage,
} from '@pulsefeedback/shared';

/** Emails are trimmed + lowercased before validation so " A@B.com " is accepted. */
const normalizeEmail = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim().toLowerCase() : value;

/** Trimmed before validation so whitespace-only values fail @IsNotEmpty. */
const trim = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim() : value;

/** Optional fields: an empty box means "no value", stored as null. */
const trimOrNull = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim() || null : value;

const IsDateOfBirth = () =>
  ValidateBy({
    name: 'isDateOfBirth',
    validator: {
      validate: (value: unknown) =>
        typeof value === 'string' && isValidDateOfBirth(value),
      defaultMessage: () =>
        'dateOfBirth must be a real date in YYYY-MM-DD format that is not in the future',
    },
  });

const LANGUAGE_MESSAGE = `preferredLanguage must be one of: ${CONTACT_LANGUAGES.join(', ')}`;
const TIMEZONE_MESSAGE =
  'timezone must be a valid IANA timezone such as Asia/Kolkata';
const GENDER_MESSAGE = `gender must be one of: ${CONTACT_GENDERS.join(', ')}`;

export const CONTACTS_DEFAULT_LIMIT = 20;
export const CONTACTS_MAX_LIMIT = 100;

/** Query strings arrive as text; "abc" becomes NaN and then fails @IsInt. */
const toNumber = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' && value.trim() !== '' ? Number(value) : value;

/** `ids=a,b` and repeated `ids=a&ids=b` both become ['a', 'b']. */
const splitIds = ({ value }: { value: unknown }): unknown => {
  const parts: unknown[] = Array.isArray(value) ? value : [value];
  if (!parts.every((p): p is string => typeof p === 'string')) return value;
  return parts
    .flatMap((p) => p.split(','))
    .map((p) => p.trim())
    .filter(Boolean);
};

/**
 * Query for GET /contacts. There is deliberately no orgId field: the org always
 * comes from the authenticated user, and the global ValidationPipe
 * (forbidNonWhitelisted) rejects a request that tries to pass one.
 */
export class ListContactsQueryDto {
  @IsOptional()
  @Transform(toNumber)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Transform(toNumber)
  @IsInt()
  @Min(1)
  @Max(CONTACTS_MAX_LIMIT)
  limit?: number;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(100)
  search?: string;

  @IsOptional()
  @IsMongoId()
  groupId?: string;

  /** Look up specific contacts (e.g. a session's selected participants) instead of listing a page. */
  @IsOptional()
  @Transform(splitIds)
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(CONTACTS_MAX_LIMIT)
  @IsMongoId({ each: true })
  ids?: string[];
}

/** GET /contacts/export: the same search and group filters as the list, without paging. */
export class ExportContactsQueryDto {
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(100)
  search?: string;

  @IsOptional()
  @IsMongoId()
  groupId?: string;
}

export class CreateContactDto {
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  name!: string;

  @Transform(normalizeEmail)
  @IsEmail()
  @MaxLength(200)
  email!: string;

  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  designation!: string;

  @Transform(trim)
  @Matches(IANA_TIMEZONE_PATTERN, { message: TIMEZONE_MESSAGE })
  @IsTimeZone({ message: TIMEZONE_MESSAGE })
  timezone!: string;

  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  city!: string;

  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  country!: string;

  @Transform(trim)
  @IsIn(CONTACT_GENDERS, { message: GENDER_MESSAGE })
  gender!: ContactGender;

  @IsOptional()
  @Transform(trimOrNull)
  @IsDateOfBirth()
  dateOfBirth?: string | null;

  @IsOptional()
  @Transform(trimOrNull)
  @IsIn(CONTACT_LANGUAGES, { message: LANGUAGE_MESSAGE })
  preferredLanguage?: ContactLanguage | null;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  department?: string | null;

  @IsOptional()
  @IsEnum(['employee', 'external'])
  contactType?: 'employee' | 'external';
}

/**
 * Each profile field may be left out, so one field can be changed on its own.
 * @ValidateIf (not @IsOptional) is used because a field that is sent must hold
 * a real value: @IsOptional would also let null through and clear it.
 * dateOfBirth and preferredLanguage are optional, so for them null is allowed and clears.
 */
export class UpdateContactDto {
  @ValidateIf((o: UpdateContactDto) => o.name !== undefined)
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  name?: string;

  @ValidateIf((o: UpdateContactDto) => o.email !== undefined)
  @Transform(normalizeEmail)
  @IsEmail()
  @MaxLength(200)
  email?: string;

  @ValidateIf((o: UpdateContactDto) => o.designation !== undefined)
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  designation?: string;

  @ValidateIf((o: UpdateContactDto) => o.timezone !== undefined)
  @Transform(trim)
  @Matches(IANA_TIMEZONE_PATTERN, { message: TIMEZONE_MESSAGE })
  @IsTimeZone({ message: TIMEZONE_MESSAGE })
  timezone?: string;

  @ValidateIf((o: UpdateContactDto) => o.city !== undefined)
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  city?: string;

  @ValidateIf((o: UpdateContactDto) => o.country !== undefined)
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  country?: string;

  @ValidateIf((o: UpdateContactDto) => o.gender !== undefined)
  @Transform(trim)
  @IsIn(CONTACT_GENDERS, { message: GENDER_MESSAGE })
  gender?: ContactGender;

  @IsOptional()
  @Transform(trimOrNull)
  @IsDateOfBirth()
  dateOfBirth?: string | null;

  @IsOptional()
  @Transform(trimOrNull)
  @IsIn(CONTACT_LANGUAGES, { message: LANGUAGE_MESSAGE })
  preferredLanguage?: ContactLanguage | null;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  department?: string | null;

  @IsOptional()
  @IsEnum(['employee', 'external'])
  contactType?: 'employee' | 'external';
}
