import { BadRequestException, ValidationPipe } from '@nestjs/common';
import type { Response } from 'express';
import { Model, Types } from 'mongoose';
import type {
  ContactDocument,
  ContactGroupDocument,
} from '../schemas/contact.schema';
import { ContactsController } from './contacts.controller';
import { ContactsService, csvCell } from './contacts.service';
import { ExportContactsQueryDto } from './dto/contact.dto';
import { noUsers } from './linked-users.fixture';

const ORG_A = '64b000000000000000000001';
const ORG_B = '64b000000000000000000002';
const GROUP = '64b0000000000000000000a1';

const HEADER =
  'Name,Email,Department,Designation,Timezone,City,Country,Gender,Date of birth,Preferred language';

type Doc = Record<string, unknown>;
type Filter = Record<string, unknown>;

const same = (a: unknown, b: unknown) => String(a) === String(b);

/** The MongoDB matching the contacts filter uses: equality, array membership, $in, $regex, $or. */
function matches(doc: Doc, filter: Filter): boolean {
  return Object.entries(filter).every(([key, cond]) => {
    if (key === '$or') return (cond as Filter[]).some((f) => matches(doc, f));
    const value = doc[key];
    if (cond && typeof cond === 'object' && !(cond instanceof Types.ObjectId)) {
      const c = cond as { $in?: unknown[]; $regex?: string; $options?: string };
      if (c.$in) return c.$in.some((x) => same(value, x));
      if (c.$regex !== undefined) {
        return (
          typeof value === 'string' &&
          new RegExp(c.$regex, c.$options).test(value)
        );
      }
      return false;
    }
    return Array.isArray(value)
      ? value.some((v) => same(v, cond))
      : same(value, cond);
  });
}

function contact(orgId: string, name: string, extra: Doc = {}): Doc {
  return {
    _id: new Types.ObjectId(),
    orgId: new Types.ObjectId(orgId),
    name,
    email: `${name.toLowerCase().replace(/[^a-z0-9]/g, '.')}@example.com`,
    groupIds: [],
    contactType: 'employee',
    createdAt: new Date(),
    ...extra,
  };
}

/** An in-memory Contact model: find() filters like MongoDB and sorts by name then _id. */
function setup(seed: Doc[] = []) {
  const db = [...seed];
  const model = {
    find: jest.fn((filter: Filter) => {
      let rows = db.filter((d) => matches(d, filter));
      const q = {
        sort: () => {
          rows = [...rows].sort(
            (a, b) =>
              String(a.name).localeCompare(String(b.name)) ||
              String(a._id).localeCompare(String(b._id)),
          );
          return q;
        },
        lean: () => Promise.resolve(rows),
      };
      return q;
    }),
    create: jest.fn((doc: Doc) => {
      const row = { _id: new Types.ObjectId(), ...doc };
      db.push(row);
      return Promise.resolve({ toObject: () => row });
    }),
  };
  const service = new ContactsService(
    model as unknown as Model<ContactDocument>,
    {} as Model<ContactGroupDocument>,
    noUsers,
  );
  return { service, model, db };
}

/** Splits an export into rows of cells (no cell in these tests holds a line break). */
const rows = (csv: string) =>
  csv
    .trimEnd()
    .split('\n')
    .map((line) => line.split(','));

describe('csvCell', () => {
  it('leaves plain values alone', () => {
    expect(csvCell('Asha Rao')).toBe('Asha Rao');
    expect(csvCell('')).toBe('');
  });

  it('quotes commas, quotes and line breaks, doubling quotes', () => {
    expect(csvCell('Pune, India')).toBe('"Pune, India"');
    expect(csvCell('The "Boss"')).toBe('"The ""Boss"""');
    expect(csvCell('Line 1\nLine 2')).toBe('"Line 1\nLine 2"');
    expect(csvCell('Line 1\r\nLine 2')).toBe('"Line 1\r\nLine 2"');
  });
});

describe('ContactsService.exportCsv', () => {
  it('writes clear headings, every profile field, and empty cells for missing values', async () => {
    const { service } = setup([
      contact(ORG_A, 'Asha Rao', {
        email: 'asha@example.com',
        department: 'Engineering',
        designation: 'Product Manager',
        timezone: 'Asia/Kolkata',
        city: 'Bengaluru',
        country: 'India',
        gender: 'female',
        dateOfBirth: '1990-02-28',
        preferredLanguage: 'en',
      }),
      contact(ORG_A, 'Old Contact', { email: 'old@example.com' }),
    ]);
    const csv = await service.exportCsv(ORG_A);
    const [header, asha, old] = csv.trimEnd().split('\n');

    expect(header).toBe(HEADER);
    expect(asha).toBe(
      'Asha Rao,asha@example.com,Engineering,Product Manager,Asia/Kolkata,Bengaluru,India,Female,1990-02-28,English',
    );
    expect(old).toBe('Old Contact,old@example.com,,,,,,,,');
    expect(csv.endsWith('\n')).toBe(true);
  });

  it('writes only the header row when nothing matches', async () => {
    const { service } = setup();
    expect(await service.exportCsv(ORG_A)).toBe(`${HEADER}\n`);
  });

  it('exports every matching contact, not one page, sorted by name', async () => {
    const seed = Array.from({ length: 150 }, (_, i) =>
      contact(ORG_A, `Person ${String(150 - i).padStart(3, '0')}`),
    );
    const { service } = setup(seed);
    const data = rows(await service.exportCsv(ORG_A)).slice(1);
    expect(data).toHaveLength(150);
    expect(data[0][0]).toBe('Person 001');
    expect(data[149][0]).toBe('Person 150');
  });

  it("never includes another organisation's contacts", async () => {
    const { service, model } = setup([
      contact(ORG_A, 'Asha'),
      contact(ORG_B, 'Bianca'),
      contact(ORG_B, 'Asha B', { email: 'asha.b@example.com' }),
    ]);
    const names = rows(await service.exportCsv(ORG_A, { search: 'asha' }))
      .slice(1)
      .map((r) => r[0]);
    expect(names).toEqual(['Asha']);
    expect(model.find.mock.calls[0][0]).toMatchObject({
      orgId: new Types.ObjectId(ORG_A),
    });
  });

  it('applies the search to name and email, ignoring case', async () => {
    const { service } = setup([
      contact(ORG_A, 'Asha Rao'),
      contact(ORG_A, 'Ravi', { email: 'ravi.asha@example.com' }),
      contact(ORG_A, 'Sam'),
    ]);
    const names = rows(await service.exportCsv(ORG_A, { search: 'ASHA' }))
      .slice(1)
      .map((r) => r[0]);
    expect(names).toEqual(['Asha Rao', 'Ravi']);
  });

  it('treats regex characters in the search literally', async () => {
    const { service } = setup([
      contact(ORG_A, 'A.B Ltd'),
      contact(ORG_A, 'AxB Ltd'),
    ]);
    const names = rows(await service.exportCsv(ORG_A, { search: 'A.B' }))
      .slice(1)
      .map((r) => r[0]);
    expect(names).toEqual(['A.B Ltd']);
  });

  it('applies the group filter, alone and with a search', async () => {
    const inGroup = { groupIds: [new Types.ObjectId(GROUP)] };
    const { service } = setup([
      contact(ORG_A, 'Asha', inGroup),
      contact(ORG_A, 'Ashok'),
      contact(ORG_A, 'Ravi', inGroup),
    ]);
    const exported = async (q: ExportContactsQueryDto) =>
      rows(await service.exportCsv(ORG_A, q))
        .slice(1)
        .map((r) => r[0]);
    expect(await exported({ groupId: GROUP })).toEqual(['Asha', 'Ravi']);
    expect(await exported({ groupId: GROUP, search: 'ash' })).toEqual(['Asha']);
  });

  it('rejects an invalid group id', async () => {
    const { service } = setup();
    await expect(
      service.exportCsv(ORG_A, { groupId: 'nope' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('escapes commas, quotes and line breaks in cells', async () => {
    const { service } = setup([
      contact(ORG_A, 'Rao, Asha', {
        email: 'asha@example.com',
        designation: 'Lead "Ops"',
        city: 'Line 1\nLine 2',
      }),
    ]);
    const csv = await service.exportCsv(ORG_A);
    expect(csv).toContain(
      '"Rao, Asha",asha@example.com,,"Lead ""Ops""",,"Line 1\nLine 2",,,,',
    );
  });

  it('exports a file that imports back with every field', async () => {
    const source = setup([
      contact(ORG_A, 'Asha, Rao', {
        email: 'asha@example.com',
        department: 'People "Ops"',
        designation: 'Manager',
        timezone: 'Europe/London',
        city: 'London',
        country: 'United Kingdom',
        gender: 'non_binary',
      }),
    ]);
    const csv = await source.service.exportCsv(ORG_A);

    const target = setup();
    const result = await target.service.importCsv(ORG_B, csv);
    expect(result).toMatchObject({ imported: 1, invalid: 0 });
    expect(target.db[0]).toMatchObject({
      name: 'Asha, Rao',
      email: 'asha@example.com',
      department: 'People "Ops"',
      designation: 'Manager',
      timezone: 'Europe/London',
      city: 'London',
      country: 'United Kingdom',
      gender: 'non_binary',
    });
  });
});

describe('GET /contacts/export', () => {
  // Same options as main.ts.
  const pipe = new ValidationPipe({
    whitelist: true,
    transform: true,
    forbidNonWhitelisted: true,
  });
  const parse = (query: unknown) =>
    pipe.transform(query, { type: 'query', metatype: ExportContactsQueryDto });

  it('accepts search and groupId, trimming the search', async () => {
    await expect(parse({ search: '  asha ', groupId: GROUP })).resolves.toEqual(
      { search: 'asha', groupId: GROUP },
    );
    await expect(parse({})).resolves.toEqual({});
  });

  it.each([
    ['an invalid groupId', { groupId: 'nope' }],
    ['a search over 100 characters', { search: 'a'.repeat(101) }],
    ['an orgId', { orgId: ORG_B }],
    ['paging', { page: '2' }],
  ])('rejects %s', async (_label, query) => {
    await expect(parse(query)).rejects.toBeInstanceOf(BadRequestException);
  });

  it("exports the signed-in user's organisation with the request's filters", async () => {
    const service = {
      exportCsv: jest.fn().mockResolvedValue(`${HEADER}\n`),
    };
    const controller = new ContactsController(
      service as unknown as ContactsService,
    );
    const res = { send: jest.fn() };
    await controller.exportCsv(
      { user: { orgId: ORG_A } } as never,
      { search: 'asha' },
      res as unknown as Response,
    );
    expect(service.exportCsv).toHaveBeenCalledWith(ORG_A, { search: 'asha' });
    expect(res.send).toHaveBeenCalledWith(`${HEADER}\n`);
  });
});
