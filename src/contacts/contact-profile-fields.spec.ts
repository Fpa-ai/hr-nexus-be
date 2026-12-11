import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { Model, Types } from 'mongoose';
import { CONTACT_GENDERS } from '@pulsefeedback/shared';
import type {
  ContactDocument,
  ContactGroupDocument,
} from '../schemas/contact.schema';
import { ContactsService } from './contacts.service';
import { CreateContactDto, UpdateContactDto } from './dto/contact.dto';
import { noUsers } from './linked-users.fixture';

/**
 * The five profile fields the Add/Edit Contact form sends: designation, timezone, city,
 * country and gender. Covers validation (with the exact messages the dashboard maps onto
 * its fields), and create → fetch → edit → fetch on an in-memory Contact model.
 */

const ORG_A = '64b000000000000000000001';
const ORG_B = '64b000000000000000000002';

const PROFILE = {
  designation: 'Product Manager',
  timezone: 'Asia/Kolkata',
  city: 'Bengaluru',
  country: 'India',
  gender: 'female',
};
const VALID = { name: 'Asha Rao', email: 'asha@example.com', ...PROFILE };
const FIELDS = Object.keys(PROFILE) as (keyof typeof PROFILE)[];

// Same options as main.ts.
const pipe = new ValidationPipe({
  whitelist: true,
  transform: true,
  forbidNonWhitelisted: true,
});
const parse = (
  metatype: typeof CreateContactDto | typeof UpdateContactDto,
  body: unknown,
) => pipe.transform(body, { type: 'body', metatype });

/** The validation messages a 400 would carry, or [] when the body is accepted. */
async function messages(
  metatype: typeof CreateContactDto | typeof UpdateContactDto,
  body: unknown,
): Promise<string[]> {
  try {
    await parse(metatype, body);
    return [];
  } catch (err) {
    expect(err).toBeInstanceOf(BadRequestException);
    const res = (err as BadRequestException).getResponse() as {
      message: string[];
    };
    return res.message;
  }
}

describe('profile field validation', () => {
  it('requires all five on create, naming each field in its message', async () => {
    for (const field of FIELDS) {
      const errors = await messages(CreateContactDto, {
        ...VALID,
        [field]: undefined,
      });
      expect(errors.length).toBeGreaterThan(0);
      expect(errors.every((m) => m.startsWith(`${field} `))).toBe(true);
    }
  });

  it('rejects blank text fields with "should not be empty"', async () => {
    for (const field of ['designation', 'city', 'country'] as const) {
      expect(
        await messages(CreateContactDto, { ...VALID, [field]: '   ' }),
      ).toEqual([`${field} should not be empty`]);
    }
  });

  it('caps designation, city and country at 120 characters', async () => {
    for (const field of ['designation', 'city', 'country'] as const) {
      expect(
        await messages(CreateContactDto, {
          ...VALID,
          [field]: 'x'.repeat(120),
        }),
      ).toEqual([]);
      expect(
        await messages(CreateContactDto, {
          ...VALID,
          [field]: 'x'.repeat(121),
        }),
      ).toEqual([`${field} must be shorter than or equal to 120 characters`]);
    }
  });

  it('accepts IANA timezones only', async () => {
    for (const timezone of [
      'UTC',
      'Europe/London',
      'America/Argentina/Salta',
    ]) {
      expect(await messages(CreateContactDto, { ...VALID, timezone })).toEqual(
        [],
      );
    }
    for (const timezone of ['IST', 'GMT+5:30', 'Mars/Olympus']) {
      expect(
        await messages(CreateContactDto, { ...VALID, timezone }),
      ).toContain(
        'timezone must be a valid IANA timezone such as Asia/Kolkata',
      );
    }
  });

  it('accepts exactly the shared gender values', async () => {
    for (const gender of CONTACT_GENDERS) {
      expect(await messages(CreateContactDto, { ...VALID, gender })).toEqual(
        [],
      );
    }
    expect(
      await messages(CreateContactDto, { ...VALID, gender: 'Female' }),
    ).toEqual([`gender must be one of: ${CONTACT_GENDERS.join(', ')}`]);
  });

  it('lets an update set any one field, trimmed', async () => {
    await expect(parse(UpdateContactDto, { city: '  Pune ' })).resolves.toEqual(
      { city: 'Pune' },
    );
    await expect(parse(UpdateContactDto, { gender: 'male' })).resolves.toEqual({
      gender: 'male',
    });
  });

  it('never lets an update clear a field', async () => {
    for (const field of FIELDS) {
      expect(
        (await messages(UpdateContactDto, { [field]: null })).length,
      ).toBeGreaterThan(0);
    }
    expect(await messages(UpdateContactDto, { country: '' })).toEqual([
      'country should not be empty',
    ]);
  });
});

type Doc = Record<string, unknown>;
type Filter = Record<string, unknown>;

const same = (a: unknown, b: unknown) => String(a) === String(b);
function matches(doc: Doc, filter: Filter): boolean {
  return Object.entries(filter).every(([key, cond]) => {
    if (cond && typeof cond === 'object' && '$ne' in cond) {
      return !same(doc[key], cond.$ne);
    }
    return same(doc[key], cond);
  });
}

/** An in-memory Contact model supporting what create/get/update use. */
function setup(seed: Doc[] = []) {
  const db: Doc[] = seed;
  const lean = <T>(value: T) => ({ lean: () => Promise.resolve(value) });
  const model = {
    findOne: (f: Filter) => lean(db.find((d) => matches(d, f)) ?? null),
    create: (doc: Doc) => {
      const row = { _id: new Types.ObjectId(), createdAt: new Date(), ...doc };
      db.push(row);
      return Promise.resolve({ toObject: () => ({ ...row }) });
    },
    findOneAndUpdate: (f: Filter, update: { $set: Doc }) => {
      const row = db.find((d) => matches(d, f));
      if (row) Object.assign(row, update.$set);
      return lean(row ? { ...row } : null);
    },
  };
  const service = new ContactsService(
    model as unknown as Model<ContactDocument>,
    {} as Model<ContactGroupDocument>,
    noUsers,
  );
  return { service, db };
}

const asCreate = async (body: unknown) =>
  (await parse(CreateContactDto, body)) as CreateContactDto;
const asUpdate = async (body: unknown) =>
  (await parse(UpdateContactDto, body)) as UpdateContactDto;

describe('saving and fetching the profile fields', () => {
  it('create stores and returns all five, trimmed', async () => {
    const { service, db } = setup();
    const created = await service.createContact(
      ORG_A,
      await asCreate({
        ...VALID,
        designation: ' Product Manager ',
        city: ' Bengaluru',
        country: 'India  ',
      }),
    );
    expect(created).toMatchObject(PROFILE);
    expect(db[0]).toMatchObject(PROFILE);
    await expect(service.getContact(ORG_A, created.id)).resolves.toMatchObject(
      PROFILE,
    );
  });

  it('edit changes only the fields sent and fetch returns the result', async () => {
    const { service } = setup();
    const { id } = await service.createContact(ORG_A, await asCreate(VALID));

    const updated = await service.updateContact(
      ORG_A,
      id,
      await asUpdate({
        designation: 'Head of Product',
        timezone: 'Europe/London',
      }),
    );
    expect(updated).toMatchObject({
      ...PROFILE,
      designation: 'Head of Product',
      timezone: 'Europe/London',
    });
    await expect(service.getContact(ORG_A, id)).resolves.toMatchObject({
      designation: 'Head of Product',
      timezone: 'Europe/London',
      city: 'Bengaluru',
      country: 'India',
      gender: 'female',
    });
  });

  it('can update every field together', async () => {
    const { service } = setup();
    const { id } = await service.createContact(ORG_A, await asCreate(VALID));
    const next = {
      designation: 'Analyst',
      timezone: 'America/New_York',
      city: 'New York',
      country: 'United States',
      gender: 'prefer_not_to_say',
    };
    await service.updateContact(ORG_A, id, await asUpdate(next));
    await expect(service.getContact(ORG_A, id)).resolves.toMatchObject(next);
  });

  it('returns older contacts without the fields as null, and fills them in one at a time', async () => {
    const _id = new Types.ObjectId();
    const { service } = setup([
      {
        _id,
        orgId: new Types.ObjectId(ORG_A),
        name: 'Old Contact',
        email: 'old@example.com',
        groupIds: [],
        contactType: 'employee',
        createdAt: new Date('2025-01-01T00:00:00Z'),
      },
    ]);
    const id = String(_id);
    await expect(service.getContact(ORG_A, id)).resolves.toMatchObject({
      designation: null,
      timezone: null,
      city: null,
      country: null,
      gender: null,
    });

    await service.updateContact(ORG_A, id, await asUpdate({ city: 'Delhi' }));
    await expect(service.getContact(ORG_A, id)).resolves.toMatchObject({
      city: 'Delhi',
      designation: null,
      gender: null,
    });
  });

  it('returns a stored gender label as its shared value', async () => {
    const _id = new Types.ObjectId();
    const { service } = setup([
      {
        _id,
        orgId: new Types.ObjectId(ORG_A),
        name: 'Imported',
        email: 'imported@example.com',
        gender: 'Non-binary',
        groupIds: [],
        createdAt: new Date(),
      },
    ]);
    const fetched = await service.getContact(ORG_A, String(_id));
    expect(CONTACT_GENDERS).toContain(fetched.gender);
  });

  it('does not let another org edit or read the fields', async () => {
    const { service } = setup();
    const { id } = await service.createContact(ORG_A, await asCreate(VALID));
    await expect(
      service.updateContact(ORG_B, id, await asUpdate({ city: 'Elsewhere' })),
    ).rejects.toThrow('Contact not found');
    await expect(service.getContact(ORG_B, id)).rejects.toThrow(
      'Contact not found',
    );
    await expect(service.getContact(ORG_A, id)).resolves.toMatchObject({
      city: 'Bengaluru',
    });
  });
});
