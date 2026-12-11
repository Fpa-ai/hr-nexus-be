import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { isEmail, isTimeZone } from 'class-validator';
import { isDbId } from '../prisma/id.util';
import { PrismaService } from '../prisma/prisma.service';
import {
  CONTACT_GENDERS,
  CONTACT_GENDER_LABELS,
  CONTACT_LANGUAGES,
  CONTACT_LANGUAGE_LABELS,
  IANA_TIMEZONE_PATTERN,
  isValidDateOfBirth,
  type Contact as ContactDto,
  type ContactGender,
  type ContactLanguage,
  type ContactGroup as GroupDto,
  type ContactImportResult,
  type PagedResult,
} from '@pulsefeedback/shared';
import {
  CONTACTS_DEFAULT_LIMIT,
  CONTACTS_MAX_LIMIT,
  CreateContactDto,
  ExportContactsQueryDto,
  ListContactsQueryDto,
  UpdateContactDto,
} from './dto/contact.dto';
import { CreateGroupDto, UpdateGroupDto } from './dto/group.dto';

/** Row-level problems returned by an import; the counts always cover every row. */
const CSV_IMPORT_MAX_ERRORS = 50;

/** Column order of the CSV export; also the order import assumes when a file has no header row. */
const CSV_COLUMNS = [
  'name',
  'email',
  'department',
  'designation',
  'timezone',
  'city',
  'country',
  'gender',
  'dateOfBirth',
  'preferredLanguage',
] as const;
type CsvColumn = (typeof CSV_COLUMNS)[number];

/** Export header row. Import reads these back (it ignores case, spaces and punctuation). */
const CSV_HEADINGS: Record<CsvColumn, string> = {
  name: 'Name',
  email: 'Email',
  department: 'Department',
  designation: 'Designation',
  timezone: 'Timezone',
  city: 'City',
  country: 'Country',
  gender: 'Gender',
  dateOfBirth: 'Date of birth',
  preferredLanguage: 'Preferred language',
};

/** Quotes a cell that holds a comma, quote or line break, doubling any quotes. */
export function csvCell(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

/** Other header spellings accepted on import, written as normalised by csvColumns. */
const CSV_HEADER_ALIASES: Record<string, string> = {
  dob: 'dateofbirth',
  birthdate: 'dateofbirth',
  language: 'preferredlanguage',
};

@Injectable()
export class ContactsService {
  constructor(private readonly prisma: PrismaService) {}

  async listContacts(
    orgId: string,
    query: ListContactsQueryDto = {},
  ): Promise<PagedResult<ContactDto>> {
    if (query.ids) return this.listContactsByIds(orgId, query);

    const page = query.page ?? 1;
    const limit = Math.min(
      query.limit ?? CONTACTS_DEFAULT_LIMIT,
      CONTACTS_MAX_LIMIT,
    );

    const where = this.contactsWhere(orgId, query);
    const [docs, total] = await Promise.all([
      this.prisma.contact.findMany({
        where,
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.contact.count({ where }),
    ]);

    return {
      items: await this.withLinkedUsers(
        orgId,
        docs.map((d) => this.toContact(d)),
      ),
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
    };
  }

  /**
   * The list and export filter. orgId is set first and nothing below can replace it, so
   * results are always scoped to the caller's organisation.
   */
  private contactsWhere(
    orgId: string,
    query: { search?: string; groupId?: string },
  ): Prisma.ContactWhereInput {
    const where: Prisma.ContactWhereInput = { orgId };
    if (query.groupId) {
      this.assertValidId(query.groupId, 'group');
      where.groupIds = { has: query.groupId };
    }
    const search = query.search?.trim();
    if (search) {
      where.OR = [
        { name: { contains: search, mode: 'insensitive' } },
        { email: { contains: search, mode: 'insensitive' } },
      ];
    }
    return where;
  }

  /**
   * `ids` mode of GET /contacts: resolves known contacts (e.g. a session's selected
   * participants) via the org-scoped findByIds, so they show even when they are not
   * on the current page. Ids from another org simply aren't returned.
   */
  private async listContactsByIds(
    orgId: string,
    query: ListContactsQueryDto,
  ): Promise<PagedResult<ContactDto>> {
    const { ids = [], page, limit, search, groupId } = query;
    if (page !== undefined || limit !== undefined || search || groupId) {
      throw new BadRequestException(
        'ids cannot be combined with page, limit, search or groupId',
      );
    }
    const items = await this.findByIds(orgId, ids);
    return {
      items,
      page: 1,
      limit: ids.length,
      total: items.length,
      totalPages: items.length ? 1 : 0,
    };
  }

  /** Look up specific contacts by id, scoped to org — used by Sessions to resolve participants. */
  async findByIds(orgId: string, ids: string[]): Promise<ContactDto[]> {
    const validIds = ids.filter((id) => isDbId(id));
    if (!validIds.length) return [];
    const docs = await this.prisma.contact.findMany({
      where: { orgId, id: { in: validIds } },
    });
    return this.withLinkedUsers(
      orgId,
      docs.map((d) => this.toContact(d)),
    );
  }

  /**
   * Sets each contact's `userId` to its employee login account in the same organisation:
   * the stored Contact.userId link when it points at a user in this org, otherwise the
   * user with the same email. A contact id is never a user id; contacts with no matching
   * account get `userId: null`, and users in other organisations are never matched.
   */
  private async withLinkedUsers(
    orgId: string,
    contacts: ContactDto[],
  ): Promise<ContactDto[]> {
    if (!contacts.length) return contacts;
    const linkedIds = contacts
      .map((c) => c.userId)
      .filter((id): id is string => !!id && isDbId(id));
    const emails = [...new Set(contacts.map((c) => c.email.toLowerCase()))];
    const users = await this.prisma.user.findMany({
      where: {
        orgId,
        OR: [{ id: { in: linkedIds } }, { email: { in: emails } }],
      },
      select: { id: true, email: true },
    });
    const userIds = new Set(users.map((u) => u.id));
    const userIdByEmail = new Map(
      users.map((u) => [u.email.toLowerCase(), u.id]),
    );
    return contacts.map((c) => ({
      ...c,
      userId:
        c.userId && userIds.has(c.userId)
          ? c.userId
          : (userIdByEmail.get(c.email.toLowerCase()) ?? null),
    }));
  }

  async listGroups(orgId: string) {
    const docs = await this.prisma.contactGroup.findMany({
      where: { orgId },
      orderBy: { name: 'asc' },
    });
    return { items: docs.map((d) => this.toGroup(d)) };
  }

  /**
   * Imports new contacts from CSV text. Every row ends up in exactly one bucket:
   * - invalid: no name, a bad email, or a value that is too long
   * - duplicate: the same email (ignoring case) appeared earlier in the file
   * - skipped: a contact with that email already exists in this org (left unchanged)
   * - imported: created as a new contact
   * `items` lists the file's contacts, new or already existing, so callers such as the
   * session wizard can select everyone the file names.
   */
  async importCsv(orgId: string, csv: string): Promise<ContactImportResult> {
    // Keep the 1-based line number of every non-blank line for error messages.
    const lines = csv
      .split(/\r?\n/)
      .map((text, i) => ({ text: text.trim(), line: i + 1 }))
      .filter((l) => l.text);
    const result: ContactImportResult = {
      imported: 0,
      skipped: 0,
      invalid: 0,
      duplicates: 0,
      incomplete: 0,
      errors: [],
      items: [],
    };
    if (!lines.length) return result;

    const header = lines[0].text.toLowerCase();
    const hasHeader = header.includes('email') || header.includes('name');
    const rows = hasHeader ? lines.slice(1) : lines;
    const columns = this.csvColumns(
      hasHeader ? this.parseCsvLine(lines[0].text) : null,
    );

    const reject = (line: number, reason: string, email?: string) => {
      result.invalid++;
      if (result.errors.length < CSV_IMPORT_MAX_ERRORS) {
        result.errors.push({ row: line, ...(email ? { email } : {}), reason });
      }
    };

    // Validate every row first, so existing contacts can be looked up in one query.
    const valid: Array<{
      line: number;
      email: string;
      doc: Record<string, unknown>;
    }> = [];
    const seen = new Set<string>();
    for (const { text, line } of rows) {
      const parts = this.parseCsvLine(text);
      const cell = (column: CsvColumn): string =>
        columns[column] >= 0 ? (parts[columns[column]] ?? '') : '';
      const name = cell('name');
      const email = this.normalizeEmail(cell('email'));

      if (!name) {
        reject(line, 'Name is required', email || undefined);
        continue;
      }
      if (name.length > 200) {
        reject(
          line,
          'Name must be 200 characters or fewer',
          email || undefined,
        );
        continue;
      }
      if (!email) {
        reject(line, 'Email is required');
        continue;
      }
      if (email.length > 200 || !isEmail(email)) {
        reject(line, 'Email is not a valid email address', email);
        continue;
      }
      if (seen.has(email)) {
        result.duplicates++;
        continue;
      }
      seen.add(email);

      // Profile fields are only kept when the row holds a usable value; anything
      // missing or invalid stays null and shows as empty in the dashboard.
      const profile: Record<string, string> = {};
      if (cell('designation')) profile.designation = cell('designation');
      if (this.isIanaTimezone(cell('timezone')))
        profile.timezone = cell('timezone');
      if (cell('city')) profile.city = cell('city');
      if (cell('country')) profile.country = cell('country');
      const gender = this.parseGender(cell('gender'));
      if (gender) profile.gender = gender;
      if (isValidDateOfBirth(cell('dateOfBirth')))
        profile.dateOfBirth = cell('dateOfBirth');
      const language = this.parseLanguage(cell('preferredLanguage'));
      if (language) profile.preferredLanguage = language;

      valid.push({
        line,
        email,
        doc: {
          orgId,
          name,
          email,
          department: cell('department') || null,
          contactType: 'employee',
          groupIds: [],
          ...profile,
        },
      });
    }

    // Emails are stored lowercased, so this is a case-insensitive match, scoped to the org.
    const existing = valid.length
      ? await this.prisma.contact.findMany({
          where: {
            orgId,
            email: { in: valid.map((v) => v.email) },
          },
        })
      : [];
    const existingByEmail = new Map(existing.map((d) => [String(d.email), d]));

    for (const { email, doc } of valid) {
      const found = existingByEmail.get(email);
      if (found) {
        result.skipped++;
        result.items.push(this.toContact(found));
        continue;
      }
      try {
        const created = await this.prisma.contact.create({
          data: {
            orgId,
            name: String(doc.name),
            email: String(doc.email),
            department: (doc.department as string | null) ?? null,
            contactType: 'employee',
            groupIds: [],
            designation: (doc.designation as string | undefined) ?? null,
            timezone: (doc.timezone as string | undefined) ?? null,
            city: (doc.city as string | undefined) ?? null,
            country: (doc.country as string | undefined) ?? null,
            gender: (doc.gender as string | undefined) ?? null,
            dateOfBirth: (doc.dateOfBirth as string | undefined) ?? null,
            preferredLanguage: (doc.preferredLanguage as string | undefined) ?? null,
          },
        });
        const contact = this.toContact(created);
        result.imported++;
        if (
          !contact.designation ||
          !contact.timezone ||
          !contact.city ||
          !contact.country ||
          !contact.gender
        ) {
          result.incomplete++;
        }
        result.items.push(contact);
      } catch (err) {
        // Created by another request since the lookup: the unique index kept it single.
        if (!this.isDuplicateKeyError(err)) throw err;
        result.skipped++;
      }
    }

    result.items = await this.withLinkedUsers(orgId, result.items);
    return result;
  }

  /**
   * Every contact in the org that matches the list's search and group filter (not just
   * one page), sorted like the list. Empty fields are empty cells.
   */
  async exportCsv(
    orgId: string,
    query: ExportContactsQueryDto = {},
  ): Promise<string> {
    const docs = await this.prisma.contact.findMany({
      where: this.contactsWhere(orgId, query),
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
    });
    const lines = [CSV_COLUMNS.map((c) => CSV_HEADINGS[c]).join(',')];
    for (const d of docs) {
      const gender = this.parseGender(String(d.gender ?? ''));
      const language = this.parseLanguage(String(d.preferredLanguage ?? ''));
      lines.push(
        [
          csvCell(String(d.name ?? '')),
          csvCell(String(d.email ?? '')),
          csvCell(String(d.department ?? '')),
          csvCell(String(d.designation ?? '')),
          csvCell(String(d.timezone ?? '')),
          csvCell(String(d.city ?? '')),
          csvCell(String(d.country ?? '')),
          csvCell(gender ? CONTACT_GENDER_LABELS[gender] : ''),
          csvCell(this.dateOfBirthOrNull(d.dateOfBirth) ?? ''),
          csvCell(language ? CONTACT_LANGUAGE_LABELS[language] : ''),
        ].join(','),
      );
    }
    return lines.join('\n') + '\n';
  }

  async createContact(orgId: string, dto: CreateContactDto): Promise<ContactDto> {
    const email = this.normalizeEmail(dto.email);

    const clash = await this.prisma.contact.findFirst({ where: { orgId, email } });
    if (clash) throw new ConflictException('A contact with this email already exists');

    try {
      const doc = await this.prisma.contact.create({
        data: {
          orgId,
          name: dto.name.trim(),
          email,
          department: dto.department?.trim() || null,
          designation: dto.designation.trim(),
          timezone: dto.timezone.trim(),
          city: dto.city.trim(),
          country: dto.country.trim(),
          gender: dto.gender,
          dateOfBirth: dto.dateOfBirth ?? null,
          preferredLanguage: dto.preferredLanguage ?? null,
          groupIds: [],
          contactType: dto.contactType ?? 'employee',
        },
      });
      return this.toContact(doc);
    } catch (err) {
      if (this.isDuplicateKeyError(err)) {
        throw new ConflictException('A contact with this email already exists');
      }
      throw err;
    }
  }

  async getContact(orgId: string, id: string): Promise<ContactDto> {
    this.assertValidId(id, 'contact');
    const doc = await this.prisma.contact.findFirst({ where: { id, orgId } });
    if (!doc) throw new NotFoundException('Contact not found');
    return this.toContact(doc);
  }

  async updateContact(
    orgId: string,
    id: string,
    dto: UpdateContactDto,
  ): Promise<ContactDto> {
    this.assertValidId(id, 'contact');

    const data: Prisma.ContactUpdateInput = {};
    if (dto.name !== undefined) data.name = dto.name.trim();
    if (dto.email !== undefined) data.email = this.normalizeEmail(dto.email);
    if (dto.department !== undefined) data.department = dto.department?.trim() || null;
    if (dto.designation !== undefined) data.designation = dto.designation.trim();
    if (dto.timezone !== undefined) data.timezone = dto.timezone.trim();
    if (dto.city !== undefined) data.city = dto.city.trim();
    if (dto.country !== undefined) data.country = dto.country.trim();
    if (dto.gender !== undefined) data.gender = dto.gender;
    if (dto.dateOfBirth !== undefined) data.dateOfBirth = dto.dateOfBirth;
    if (dto.preferredLanguage !== undefined) data.preferredLanguage = dto.preferredLanguage;
    if (dto.contactType !== undefined) data.contactType = dto.contactType;

    if (Object.keys(data).length === 0) return this.getContact(orgId, id);

    if (typeof data.email === 'string') {
      const clash = await this.prisma.contact.findFirst({
        where: { orgId, email: data.email, NOT: { id } },
      });
      if (clash) throw new ConflictException('A contact with this email already exists');
    }

    try {
      const doc = await this.prisma.contact.update({
        where: { id },
        data,
      });
      if (doc.orgId !== orgId) throw new NotFoundException('Contact not found');
      return this.toContact(doc);
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2025'
      ) {
        throw new NotFoundException('Contact not found');
      }
      if (this.isDuplicateKeyError(err)) {
        throw new ConflictException('A contact with this email already exists');
      }
      throw err;
    }
  }

  async deleteContact(orgId: string, id: string): Promise<{ id: string; deleted: true }> {
    this.assertValidId(id, 'contact');

    const existing = await this.prisma.contact.findFirst({ where: { id, orgId } });
    if (!existing) throw new NotFoundException('Contact not found');

    await this.prisma.contact.delete({ where: { id } });
    const groupIds = existing.groupIds;
    for (const gid of groupIds) {
      await this.recalcMemberCount(orgId, gid);
    }

    return { id, deleted: true };
  }

  async createGroup(orgId: string, dto: CreateGroupDto): Promise<GroupDto> {
    const name = dto.name.trim();

    if (await this.groupNameClash(orgId, name)) {
      throw new ConflictException('A group with this name already exists');
    }

    try {
      const doc = await this.prisma.contactGroup.create({
        data: { orgId, name, memberCount: 0 },
      });
      return this.toGroup(doc);
    } catch (err) {
      if (this.isDuplicateKeyError(err)) {
        throw new ConflictException('A group with this name already exists');
      }
      throw err;
    }
  }

  async updateGroup(orgId: string, id: string, dto: UpdateGroupDto): Promise<GroupDto> {
    this.assertValidId(id, 'group');
    const name = dto.name.trim();

    if (await this.groupNameClash(orgId, name, id)) {
      throw new ConflictException('A group with this name already exists');
    }

    try {
      const doc = await this.prisma.contactGroup.update({
        where: { id },
        data: { name },
      });
      if (doc.orgId !== orgId) throw new NotFoundException('Group not found');
      return this.toGroup(doc);
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2025'
      ) {
        throw new NotFoundException('Group not found');
      }
      if (this.isDuplicateKeyError(err)) {
        throw new ConflictException('A group with this name already exists');
      }
      throw err;
    }
  }

  async deleteGroup(orgId: string, id: string): Promise<{ id: string; deleted: true }> {
    this.assertValidId(id, 'group');

    const deleted = await this.prisma.contactGroup.deleteMany({ where: { id, orgId } });
    if (deleted.count === 0) throw new NotFoundException('Group not found');

    const members = await this.prisma.contact.findMany({
      where: { orgId, groupIds: { has: id } },
      select: { id: true, groupIds: true },
    });
    await Promise.all(
      members.map((c) =>
        this.prisma.contact.update({
          where: { id: c.id },
          data: { groupIds: c.groupIds.filter((g) => g !== id) },
        }),
      ),
    );

    return { id, deleted: true };
  }

  async addGroupMembers(
    orgId: string,
    groupId: string,
    contactIds: string[],
  ): Promise<GroupDto> {
    this.assertValidId(groupId, 'group');

    const group = await this.prisma.contactGroup.findFirst({
      where: { id: groupId, orgId },
    });
    if (!group) throw new NotFoundException('Group not found');

    const ids = [...new Set(contactIds)];
    ids.forEach((cid) => this.assertValidId(cid, 'contact'));

    const found = await this.prisma.contact.count({
      where: { orgId, id: { in: ids } },
    });
    if (found !== ids.length) {
      throw new NotFoundException('One or more contacts were not found in this organization');
    }

    const contacts = await this.prisma.contact.findMany({
      where: { orgId, id: { in: ids } },
      select: { id: true, groupIds: true },
    });
    await Promise.all(
      contacts.map((c) => {
        if (c.groupIds.includes(groupId)) return Promise.resolve();
        return this.prisma.contact.update({
          where: { id: c.id },
          data: { groupIds: [...c.groupIds, groupId] },
        });
      }),
    );

    const memberCount = await this.recalcMemberCount(orgId, groupId);
    return this.toGroup({ ...group, memberCount });
  }

  async removeGroupMember(
    orgId: string,
    groupId: string,
    contactId: string,
  ): Promise<GroupDto> {
    this.assertValidId(groupId, 'group');
    this.assertValidId(contactId, 'contact');

    const group = await this.prisma.contactGroup.findFirst({
      where: { id: groupId, orgId },
    });
    if (!group) throw new NotFoundException('Group not found');

    const contact = await this.prisma.contact.findFirst({
      where: { id: contactId, orgId },
    });
    if (!contact) throw new NotFoundException('Contact not found');

    await this.prisma.contact.update({
      where: { id: contactId },
      data: { groupIds: contact.groupIds.filter((g) => g !== groupId) },
    });

    const memberCount = await this.recalcMemberCount(orgId, groupId);
    return this.toGroup({ ...group, memberCount });
  }

  private async groupNameClash(
    orgId: string,
    name: string,
    excludeId?: string,
  ): Promise<boolean> {
    const clash = await this.prisma.contactGroup.findFirst({
      where: {
        orgId,
        name: { equals: name, mode: 'insensitive' },
        ...(excludeId ? { NOT: { id: excludeId } } : {}),
      },
    });
    return !!clash;
  }

  private normalizeEmail(email: string): string {
    return email.trim().toLowerCase();
  }

  /**
   * Maps each CSV column to its index in a row. Named header cells win; without one,
   * name/email/department keep their original fixed positions and the profile
   * columns are only read from a header-less file laid out like the export.
   * Header matching ignores case, spaces and underscores ("Date of Birth" = dateOfBirth).
   */
  private csvColumns(header: string[] | null): Record<CsvColumn, number> {
    const named = (header ?? []).map((h) => {
      const key = h.toLowerCase().replace(/[^a-z0-9]/g, '');
      return CSV_HEADER_ALIASES[key] ?? key;
    });
    const columns = {} as Record<CsvColumn, number>;
    CSV_COLUMNS.forEach((column, position) => {
      const found = named.indexOf(column.toLowerCase());
      if (found >= 0) columns[column] = found;
      else columns[column] = header && position > 2 ? -1 : position;
    });
    return columns;
  }

  /** Splits one CSV row, honouring "quoted, cells" and "" escapes as written by exportCsv. */
  private parseCsvLine(line: string): string[] {
    const cells: string[] = [];
    let cell = '';
    let quoted = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (quoted) {
        if (ch === '"' && line[i + 1] === '"') {
          cell += '"';
          i++;
        } else if (ch === '"') quoted = false;
        else cell += ch;
      } else if (ch === '"') quoted = true;
      else if (ch === ',') {
        cells.push(cell.trim());
        cell = '';
      } else cell += ch;
    }
    cells.push(cell.trim());
    return cells;
  }

  private isIanaTimezone(value: string): boolean {
    return IANA_TIMEZONE_PATTERN.test(value) && isTimeZone(value);
  }

  /** Accepts a stored value ("non_binary") or its label ("Non-binary"), any case. */
  private parseGender(value: string): ContactGender | null {
    const wanted = value.trim().toLowerCase();
    if (!wanted) return null;
    return (
      CONTACT_GENDERS.find(
        (g) => g === wanted || CONTACT_GENDER_LABELS[g].toLowerCase() === wanted,
      ) ?? null
    );
  }

  /** Accepts a stored code ("hi") or its label ("Hindi"), any case. */
  private parseLanguage(value: string): ContactLanguage | null {
    const wanted = value.trim().toLowerCase();
    if (!wanted) return null;
    return (
      CONTACT_LANGUAGES.find(
        (l) => l === wanted || CONTACT_LANGUAGE_LABELS[l].toLowerCase() === wanted,
      ) ?? null
    );
  }

  private dateOfBirthOrNull(value: unknown): string | null {
    return typeof value === 'string' && isValidDateOfBirth(value) ? value : null;
  }

  /** Blank or missing text becomes null so the dashboard can show it as empty. */
  private textOrNull(value: unknown): string | null {
    return typeof value === 'string' && value.trim() ? value.trim() : null;
  }

  private assertValidId(id: string, label: string): void {
    if (!isDbId(id)) {
      throw new BadRequestException(`Invalid ${label} id`);
    }
  }

  private isDuplicateKeyError(err: unknown): boolean {
    return (
      err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002'
    );
  }

  /** Counts the real members and stores the result, so the cache cannot drift. */
  private async recalcMemberCount(orgId: string, groupId: string): Promise<number> {
    const memberCount = await this.prisma.contact.count({
      where: { orgId, groupIds: { has: groupId } },
    });
    await this.prisma.contactGroup.update({
      where: { id: groupId },
      data: { memberCount },
    });
    return memberCount;
  }

  private toContact(
    d: {
      id: string;
      orgId: string;
      name: string;
      email: string;
      department: string | null;
      designation: string | null;
      timezone: string | null;
      city: string | null;
      country: string | null;
      gender: string | null;
      dateOfBirth: string | null;
      preferredLanguage: string | null;
      groupIds: string[];
      contactType: string;
      userId: string | null;
      createdAt: Date;
    },
  ): ContactDto {
    return {
      id: d.id,
      orgId: d.orgId,
      name: d.name,
      email: d.email,
      department: d.department,
      designation: this.textOrNull(d.designation),
      timezone: this.textOrNull(d.timezone),
      city: this.textOrNull(d.city),
      country: this.textOrNull(d.country),
      gender: this.parseGender(d.gender ?? ''),
      dateOfBirth: this.dateOfBirthOrNull(d.dateOfBirth),
      preferredLanguage: this.parseLanguage(d.preferredLanguage ?? ''),
      groupIds: d.groupIds,
      contactType: (d.contactType as ContactDto['contactType']) ?? 'employee',
      userId: d.userId,
      createdAt: d.createdAt.toISOString(),
    };
  }

  private toGroup(d: {
    id: string;
    orgId: string;
    name: string;
    memberCount: number;
    createdAt: Date;
  }): GroupDto {
    return {
      id: d.id,
      orgId: d.orgId,
      name: d.name,
      memberCount: d.memberCount,
      createdAt: d.createdAt.toISOString(),
    };
  }
}
