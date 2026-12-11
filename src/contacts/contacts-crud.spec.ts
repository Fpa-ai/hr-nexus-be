import {
  BadRequestException,
  ConflictException,
  NotFoundException,
  ValidationPipe,
} from '@nestjs/common';
import { Model, Types } from 'mongoose';
import {
  ContactSchema,
  type ContactDocument,
  type ContactGroupDocument,
} from '../schemas/contact.schema';
import { ContactsController } from './contacts.controller';
import { ContactsService } from './contacts.service';
import { CreateContactDto, UpdateContactDto } from './dto/contact.dto';
import { noUsers } from './linked-users.fixture';

const ORG_A = '64b000000000000000000001';
const ORG_B = '64b000000000000000000002';
const CONTACT_ID = '64b0000000000000000000c1';

const VALID = {
  name: 'Asha Rao',
  email: 'asha@example.com',
  designation: 'Product Manager',
  timezone: 'Asia/Kolkata',
  city: 'Bengaluru',
  country: 'India',
  gender: 'female',
};

type Filter = Record<string, unknown>;

const lean = <T>(value: T) => ({ lean: jest.fn().mockResolvedValue(value) });

function stored(overrides: Record<string, unknown> = {}) {
  return {
    _id: new Types.ObjectId(CONTACT_ID),
    orgId: new Types.ObjectId(ORG_A),
    ...VALID,
    groupIds: [],
    contactType: 'employee',
    createdAt: new Date('2026-01-01T00:00:00Z'),
    ...overrides,
  };
}

const duplicateKeyError = () =>
  Object.assign(new Error('E11000 duplicate key'), { code: 11000 });

/** A Contact model stub; each method records the filter it was called with. */
function setup() {
  const model = {
    findOne: jest.fn<ReturnType<typeof lean>, [Filter]>(() => lean(null)),
    create: jest.fn((doc: Filter) =>
      Promise.resolve({
        toObject: () => ({ _id: new Types.ObjectId(), ...doc }),
      }),
    ),
    findOneAndUpdate: jest.fn<
      ReturnType<typeof lean>,
      [Filter, Filter, Filter]
    >(() => lean(stored())),
    findOneAndDelete: jest.fn<ReturnType<typeof lean>, [Filter]>(() =>
      lean(stored()),
    ),
    countDocuments: jest.fn().mockResolvedValue(0),
  };
  const groups = { updateOne: jest.fn().mockResolvedValue({}) };
  const service = new ContactsService(
    model as unknown as Model<ContactDocument>,
    groups as unknown as Model<ContactGroupDocument>,
    noUsers,
  );
  return { service, model, groups };
}

const create = (o: Partial<CreateContactDto> = {}) =>
  ({ ...VALID, ...o }) as CreateContactDto;

describe('ContactsService.createContact', () => {
  it('creates the contact in the caller org with a normalised email', async () => {
    const { service, model } = setup();
    const res = await service.createContact(
      ORG_A,
      create({ name: '  Asha Rao ', email: ' Asha@Example.COM ' }),
    );

    expect(model.create).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: new Types.ObjectId(ORG_A),
        name: 'Asha Rao',
        email: 'asha@example.com',
      }),
    );
    expect(res).toMatchObject({ orgId: ORG_A, email: 'asha@example.com' });
  });

  it('rejects an email already used in the same org with 409', async () => {
    const { service, model } = setup();
    model.findOne.mockReturnValueOnce(lean(stored()));

    await expect(service.createContact(ORG_A, create())).rejects.toThrow(
      new ConflictException('A contact with this email already exists'),
    );
    expect(model.findOne.mock.calls[0][0]).toEqual({
      orgId: new Types.ObjectId(ORG_A),
      email: 'asha@example.com',
    });
    expect(model.create).not.toHaveBeenCalled();
  });

  it('only checks for duplicates inside the caller org', async () => {
    const { service, model } = setup();
    await service.createContact(ORG_B, create());
    expect(model.findOne.mock.calls[0][0].orgId).toEqual(
      new Types.ObjectId(ORG_B),
    );
  });

  it('turns a duplicate-key error from the unique index into 409 (race between requests)', async () => {
    const { service, model } = setup();
    model.create.mockRejectedValueOnce(duplicateKeyError());

    await expect(service.createContact(ORG_A, create())).rejects.toBeInstanceOf(
      ConflictException,
    );
  });

  it('rethrows other database errors unchanged', async () => {
    const { service, model } = setup();
    const boom = new Error('connection lost');
    model.create.mockRejectedValueOnce(boom);
    await expect(service.createContact(ORG_A, create())).rejects.toBe(boom);
  });
});

describe('ContactsService.getContact / updateContact / deleteContact', () => {
  it('gets a contact only within the caller org', async () => {
    const { service, model } = setup();
    model.findOne.mockReturnValueOnce(lean(stored()));
    await service.getContact(ORG_A, CONTACT_ID);

    expect(model.findOne.mock.calls[0][0]).toEqual({
      _id: new Types.ObjectId(CONTACT_ID),
      orgId: new Types.ObjectId(ORG_A),
    });
  });

  it('returns 404 for a contact that belongs to another org', async () => {
    const { service } = setup(); // findOne → null: not in this org
    await expect(service.getContact(ORG_B, CONTACT_ID)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('updates only within the caller org, with a normalised email', async () => {
    const { service, model } = setup();
    await service.updateContact(ORG_A, CONTACT_ID, {
      name: ' Asha R ',
      email: ' NEW@Example.com ',
    });

    const [filter, update] = model.findOneAndUpdate.mock.calls[0];
    expect(filter).toEqual({
      _id: new Types.ObjectId(CONTACT_ID),
      orgId: new Types.ObjectId(ORG_A),
    });
    expect(update).toEqual({
      $set: { name: 'Asha R', email: 'new@example.com' },
    });
  });

  it('returns 404 when updating a contact in another org', async () => {
    const { service, model } = setup();
    model.findOneAndUpdate.mockReturnValueOnce(lean(null));

    await expect(
      service.updateContact(ORG_B, CONTACT_ID, {
        name: 'Eve',
      }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(model.findOneAndUpdate.mock.calls[0][0].orgId).toEqual(
      new Types.ObjectId(ORG_B),
    );
  });

  it("rejects changing the email to another contact's email in the same org", async () => {
    const { service, model } = setup();
    model.findOne.mockReturnValueOnce(
      lean(stored({ _id: new Types.ObjectId() })),
    );

    await expect(
      service.updateContact(ORG_A, CONTACT_ID, {
        email: 'taken@example.com',
      }),
    ).rejects.toBeInstanceOf(ConflictException);
    // The clash check excludes the contact being edited and is org-scoped.
    expect(model.findOne.mock.calls[0][0]).toEqual({
      orgId: new Types.ObjectId(ORG_A),
      email: 'taken@example.com',
      _id: { $ne: new Types.ObjectId(CONTACT_ID) },
    });
    expect(model.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('turns a duplicate-key error on update into 409', async () => {
    const { service, model } = setup();
    model.findOneAndUpdate.mockReturnValueOnce({
      lean: jest.fn().mockRejectedValue(duplicateKeyError()),
    });
    await expect(
      service.updateContact(ORG_A, CONTACT_ID, {
        email: 'x@example.com',
      }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('deletes only within the caller org and refreshes its groups’ member counts', async () => {
    const groupId = new Types.ObjectId();
    const { service, model, groups } = setup();
    model.findOneAndDelete.mockReturnValueOnce(
      lean(stored({ groupIds: [groupId] })),
    );

    await expect(service.deleteContact(ORG_A, CONTACT_ID)).resolves.toEqual({
      id: CONTACT_ID,
      deleted: true,
    });
    expect(model.findOneAndDelete.mock.calls[0][0]).toEqual({
      _id: new Types.ObjectId(CONTACT_ID),
      orgId: new Types.ObjectId(ORG_A),
    });
    expect(groups.updateOne).toHaveBeenCalledWith(
      { _id: groupId, orgId: new Types.ObjectId(ORG_A) },
      { $set: { memberCount: 0 } },
    );
  });

  it('returns 404 when deleting a contact in another org', async () => {
    const { service, model } = setup();
    model.findOneAndDelete.mockReturnValueOnce(lean(null));
    await expect(
      service.deleteContact(ORG_B, CONTACT_ID),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it.each([
    ['get', (s: ContactsService) => s.getContact(ORG_A, 'bad-id')],
    ['update', (s: ContactsService) => s.updateContact(ORG_A, 'bad-id', {})],
    ['delete', (s: ContactsService) => s.deleteContact(ORG_A, 'bad-id')],
  ])('rejects an invalid id on %s with 400', async (_label, call) => {
    const { service } = setup();
    await expect(call(service)).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('ContactsController add/edit/delete', () => {
  it("always uses the authenticated user's orgId", async () => {
    const service = {
      createContact: jest.fn().mockResolvedValue({}),
      updateContact: jest.fn().mockResolvedValue({}),
      deleteContact: jest.fn().mockResolvedValue({}),
    };
    const controller = new ContactsController(
      service as unknown as ContactsService,
    );
    const req = { user: { orgId: ORG_A } } as never;
    const dto = create();

    await controller.createContact(req, dto);
    await controller.updateContact(req, CONTACT_ID, { name: 'X' });
    await controller.deleteContact(req, CONTACT_ID);

    expect(service.createContact).toHaveBeenCalledWith(ORG_A, dto);
    expect(service.updateContact).toHaveBeenCalledWith(ORG_A, CONTACT_ID, {
      name: 'X',
    });
    expect(service.deleteContact).toHaveBeenCalledWith(ORG_A, CONTACT_ID);
  });
});

describe('contact body validation (global ValidationPipe settings)', () => {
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

  it('accepts a valid new contact', async () => {
    await expect(parse(CreateContactDto, VALID)).resolves.toMatchObject({
      name: 'Asha Rao',
    });
  });

  it.each([
    ['missing name', { ...VALID, name: undefined }],
    ['blank name', { ...VALID, name: '   ' }],
    ['missing email', { ...VALID, email: undefined }],
    ['invalid email', { ...VALID, email: 'not-an-email' }],
    ['email without a domain', { ...VALID, email: 'asha@' }],
    ['over-long name', { ...VALID, name: 'a'.repeat(201) }],
    ['missing designation', { ...VALID, designation: undefined }],
    ['an orgId in the body', { ...VALID, orgId: ORG_B }],
  ])('rejects create with %s', async (_label, body) => {
    await expect(parse(CreateContactDto, body)).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it.each([
    ['null name', { name: null }],
    ['blank name', { name: '  ' }],
    ['null email', { email: null }],
    ['invalid email', { email: 'nope' }],
    ['an orgId in the body', { orgId: ORG_B }],
  ])('rejects update with %s', async (_label, body) => {
    await expect(parse(UpdateContactDto, body)).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('accepts a partial update and trims the name', async () => {
    await expect(parse(UpdateContactDto, { name: ' Asha ' })).resolves.toEqual({
      name: 'Asha',
    });
  });
});

describe('Contact schema', () => {
  it('has a unique { orgId, email } index so duplicates are blocked in the database', () => {
    expect(ContactSchema.indexes()).toContainEqual([
      { orgId: 1, email: 1 },
      expect.objectContaining({ unique: true }),
    ]);
  });
});
