import {
  BadRequestException,
  ConflictException,
  NotFoundException,
  ValidationPipe,
} from '@nestjs/common';
import { Model, Types } from 'mongoose';
import {
  ContactGroupSchema,
  type ContactDocument,
  type ContactGroupDocument,
} from '../schemas/contact.schema';
import { ContactsController } from './contacts.controller';
import { ContactsService } from './contacts.service';
import {
  AddGroupMembersDto,
  CreateGroupDto,
  UpdateGroupDto,
} from './dto/group.dto';
import { noUsers } from './linked-users.fixture';

const ORG_A = '64b000000000000000000001';
const ORG_B = '64b000000000000000000002';
const GROUP_ID = '64b0000000000000000000a1';
const C1 = '64b0000000000000000000c1';
const C2 = '64b0000000000000000000c2';

type Filter = Record<string, unknown>;
type Pattern = { $regex: string; $options: string };

const lean = <T>(value: T) => ({ lean: jest.fn().mockResolvedValue(value) });
const oid = (id: string) => new Types.ObjectId(id);

const storedGroup = (o: Record<string, unknown> = {}) => ({
  _id: oid(GROUP_ID),
  orgId: oid(ORG_A),
  name: 'Sales',
  memberCount: 0,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  ...o,
});

const duplicateKeyError = () =>
  Object.assign(new Error('E11000 duplicate key'), { code: 11000 });

function setup() {
  const groups = {
    find: jest.fn<{ sort: jest.Mock }, [Filter]>(() => ({
      sort: jest.fn(() => lean([storedGroup()])),
    })),
    findOne: jest.fn<ReturnType<typeof lean>, [Filter]>(() => lean(null)),
    create: jest.fn((doc: Filter) =>
      Promise.resolve({ toObject: () => ({ _id: oid(GROUP_ID), ...doc }) }),
    ),
    findOneAndUpdate: jest.fn<
      ReturnType<typeof lean>,
      [Filter, Filter, Filter]
    >(() => lean(storedGroup({ name: 'Renamed' }))),
    findOneAndDelete: jest.fn<ReturnType<typeof lean>, [Filter]>(() =>
      lean(storedGroup()),
    ),
    updateOne: jest.fn().mockResolvedValue({}),
  };
  const contacts = {
    findOne: jest.fn<ReturnType<typeof lean>, [Filter]>(() =>
      lean({ _id: oid(C1), orgId: oid(ORG_A) }),
    ),
    countDocuments: jest.fn<Promise<number>, [Filter]>(),
    updateMany: jest
      .fn<Promise<unknown>, [Filter, Filter]>()
      .mockResolvedValue({}),
    updateOne: jest
      .fn<Promise<unknown>, [Filter, Filter]>()
      .mockResolvedValue({}),
  };
  const service = new ContactsService(
    contacts as unknown as Model<ContactDocument>,
    groups as unknown as Model<ContactGroupDocument>,
    noUsers,
  );
  return { service, groups, contacts };
}

const regexOf = (p: Pattern) => new RegExp(p.$regex, p.$options);

describe('ContactsService groups: list / create / rename / delete', () => {
  it('lists only the caller org’s groups', async () => {
    const { service, groups } = setup();
    const res = await service.listGroups(ORG_A);
    expect(groups.find.mock.calls[0][0]).toEqual({ orgId: oid(ORG_A) });
    expect(res.items[0]).toMatchObject({ name: 'Sales', orgId: ORG_A });
  });

  it('creates a group in the caller org with a trimmed name', async () => {
    const { service, groups } = setup();
    const res = await service.createGroup(ORG_A, { name: '  Sales  ' });
    expect(groups.create).toHaveBeenCalledWith({
      orgId: oid(ORG_A),
      name: 'Sales',
      memberCount: 0,
    });
    expect(res).toMatchObject({ name: 'Sales', memberCount: 0 });
  });

  it('rejects a duplicate name in the same org, ignoring case, with 409', async () => {
    const { service, groups } = setup();
    groups.findOne.mockReturnValueOnce(lean(storedGroup()));

    await expect(service.createGroup(ORG_A, { name: 'sales' })).rejects.toThrow(
      new ConflictException('A group with this name already exists'),
    );
    const filter = groups.findOne.mock.calls[0][0];
    expect(filter.orgId).toEqual(oid(ORG_A));
    const re = regexOf(filter.name as Pattern);
    expect(re.test('Sales')).toBe(true);
    expect(re.test('SALES')).toBe(true);
    // Exact match only — not a prefix/substring match.
    expect(re.test('Sales Team')).toBe(false);
    expect(groups.create).not.toHaveBeenCalled();
  });

  it('matches special characters in names literally', async () => {
    const { service, groups } = setup();
    await service.createGroup(ORG_A, { name: 'R&D (Ops)+' });
    const re = regexOf(groups.findOne.mock.calls[0][0].name as Pattern);
    expect(re.test('r&d (ops)+')).toBe(true);
    expect(re.test('R&D Opsss')).toBe(false);
  });

  it('only checks for duplicates inside the caller org (same name in another org is allowed)', async () => {
    const { service, groups } = setup();
    await service.createGroup(ORG_B, { name: 'Sales' });
    expect(groups.findOne.mock.calls[0][0].orgId).toEqual(oid(ORG_B));
    expect(groups.create).toHaveBeenCalled();
  });

  it('turns a duplicate-key error from the unique index into 409', async () => {
    const { service, groups } = setup();
    groups.create.mockRejectedValueOnce(duplicateKeyError());
    await expect(
      service.createGroup(ORG_A, { name: 'Sales' }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('renames within the caller org; the clash check excludes the group itself', async () => {
    const { service, groups } = setup();
    await service.updateGroup(ORG_A, GROUP_ID, { name: ' SALES ' });

    const clash = groups.findOne.mock.calls[0][0];
    expect(clash.orgId).toEqual(oid(ORG_A));
    expect(clash._id).toEqual({ $ne: oid(GROUP_ID) });
    expect(groups.findOneAndUpdate.mock.calls[0].slice(0, 2)).toEqual([
      { _id: oid(GROUP_ID), orgId: oid(ORG_A) },
      { $set: { name: 'SALES' } },
    ]);
  });

  it('rejects renaming to another group’s name with 409', async () => {
    const { service, groups } = setup();
    groups.findOne.mockReturnValueOnce(
      lean(storedGroup({ _id: new Types.ObjectId() })),
    );
    await expect(
      service.updateGroup(ORG_A, GROUP_ID, { name: 'Marketing' }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(groups.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('returns 404 when renaming or deleting another org’s group', async () => {
    const { service, groups } = setup();
    groups.findOneAndUpdate.mockReturnValueOnce(lean(null));
    groups.findOneAndDelete.mockReturnValueOnce(lean(null));

    await expect(
      service.updateGroup(ORG_B, GROUP_ID, { name: 'Mine now' }),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.deleteGroup(ORG_B, GROUP_ID)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(groups.findOneAndUpdate.mock.calls[0][0].orgId).toEqual(oid(ORG_B));
    expect(groups.findOneAndDelete.mock.calls[0][0].orgId).toEqual(oid(ORG_B));
  });

  it('deletes the group and removes it from members in the same org only', async () => {
    const { service, groups, contacts } = setup();
    await expect(service.deleteGroup(ORG_A, GROUP_ID)).resolves.toEqual({
      id: GROUP_ID,
      deleted: true,
    });
    expect(groups.findOneAndDelete.mock.calls[0][0]).toEqual({
      _id: oid(GROUP_ID),
      orgId: oid(ORG_A),
    });
    expect(contacts.updateMany).toHaveBeenCalledWith(
      { orgId: oid(ORG_A), groupIds: oid(GROUP_ID) },
      { $pull: { groupIds: oid(GROUP_ID) } },
    );
  });
});

describe('ContactsService groups: membership', () => {
  it('adds contacts of the caller org and recounts members', async () => {
    const { service, groups, contacts } = setup();
    groups.findOne.mockReturnValueOnce(lean(storedGroup()));
    contacts.countDocuments.mockResolvedValueOnce(2).mockResolvedValueOnce(2);

    const res = await service.addGroupMembers(ORG_A, GROUP_ID, [C1, C2]);

    expect(groups.findOne.mock.calls[0][0]).toEqual({
      _id: oid(GROUP_ID),
      orgId: oid(ORG_A),
    });
    expect(contacts.countDocuments.mock.calls[0][0]).toEqual({
      _id: { $in: [oid(C1), oid(C2)] },
      orgId: oid(ORG_A),
    });
    expect(contacts.updateMany).toHaveBeenCalledWith(
      { _id: { $in: [oid(C1), oid(C2)] }, orgId: oid(ORG_A) },
      { $addToSet: { groupIds: oid(GROUP_ID) } },
    );
    expect(groups.updateOne).toHaveBeenCalledWith(
      { _id: oid(GROUP_ID), orgId: oid(ORG_A) },
      { $set: { memberCount: 2 } },
    );
    expect(res.memberCount).toBe(2);
  });

  it('treats a repeated contact id as one contact, not a missing one', async () => {
    const { service, groups, contacts } = setup();
    groups.findOne.mockReturnValueOnce(lean(storedGroup()));
    contacts.countDocuments.mockResolvedValueOnce(1).mockResolvedValueOnce(1);

    await expect(
      service.addGroupMembers(ORG_A, GROUP_ID, [C1, C1]),
    ).resolves.toMatchObject({ memberCount: 1 });
    expect(contacts.countDocuments.mock.calls[0][0]._id).toEqual({
      $in: [oid(C1)],
    });
  });

  it('refuses contacts that belong to another org (404, nothing changed)', async () => {
    const { service, groups, contacts } = setup();
    groups.findOne.mockReturnValueOnce(lean(storedGroup()));
    contacts.countDocuments.mockResolvedValueOnce(1); // C2 is not in ORG_A

    await expect(
      service.addGroupMembers(ORG_A, GROUP_ID, [C1, C2]),
    ).rejects.toThrow(
      new NotFoundException(
        'One or more contacts were not found in this organization',
      ),
    );
    expect(contacts.updateMany).not.toHaveBeenCalled();
  });

  it('refuses adding to another org’s group (404)', async () => {
    const { service, contacts } = setup(); // groups.findOne → null
    await expect(
      service.addGroupMembers(ORG_B, GROUP_ID, [C1]),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(contacts.updateMany).not.toHaveBeenCalled();
  });

  it('removes a member within the caller org and recounts', async () => {
    const { service, groups, contacts } = setup();
    groups.findOne.mockReturnValueOnce(lean(storedGroup()));
    contacts.countDocuments.mockResolvedValueOnce(0);

    const res = await service.removeGroupMember(ORG_A, GROUP_ID, C1);

    expect(contacts.findOne.mock.calls[0][0]).toEqual({
      _id: oid(C1),
      orgId: oid(ORG_A),
    });
    expect(contacts.updateOne).toHaveBeenCalledWith(
      { _id: oid(C1), orgId: oid(ORG_A) },
      { $pull: { groupIds: oid(GROUP_ID) } },
    );
    expect(res.memberCount).toBe(0);
  });

  it('returns 404 when removing from another org’s group or a contact of another org', async () => {
    const { service, groups, contacts } = setup();
    await expect(
      service.removeGroupMember(ORG_B, GROUP_ID, C1),
    ).rejects.toThrow(new NotFoundException('Group not found'));

    groups.findOne.mockReturnValueOnce(lean(storedGroup()));
    contacts.findOne.mockReturnValueOnce(lean(null));
    await expect(
      service.removeGroupMember(ORG_A, GROUP_ID, C2),
    ).rejects.toThrow(new NotFoundException('Contact not found'));
    expect(contacts.updateOne).not.toHaveBeenCalled();
  });

  it.each([
    [
      'update',
      (s: ContactsService) => s.updateGroup(ORG_A, 'bad', { name: 'x' }),
    ],
    ['delete', (s: ContactsService) => s.deleteGroup(ORG_A, 'bad')],
    [
      'add (group id)',
      (s: ContactsService) => s.addGroupMembers(ORG_A, 'bad', [C1]),
    ],
    [
      'remove (contact id)',
      (s: ContactsService) => s.removeGroupMember(ORG_A, GROUP_ID, 'bad'),
    ],
  ])('rejects an invalid id on %s with 400', async (_label, call) => {
    const { service } = setup();
    await expect(call(service)).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('ContactsController groups', () => {
  it("always uses the authenticated user's orgId", async () => {
    const service = {
      listGroups: jest.fn().mockResolvedValue({ items: [] }),
      createGroup: jest.fn().mockResolvedValue({}),
      updateGroup: jest.fn().mockResolvedValue({}),
      deleteGroup: jest.fn().mockResolvedValue({}),
      addGroupMembers: jest.fn().mockResolvedValue({}),
      removeGroupMember: jest.fn().mockResolvedValue({}),
    };
    const c = new ContactsController(service as unknown as ContactsService);
    const req = { user: { orgId: ORG_A } } as never;

    await c.groups(req);
    await c.createGroup(req, { name: 'Sales' });
    await c.updateGroup(req, GROUP_ID, { name: 'Ops' });
    await c.deleteGroup(req, GROUP_ID);
    await c.addGroupMembers(req, GROUP_ID, { contactIds: [C1] });
    await c.removeGroupMember(req, GROUP_ID, C1);

    expect(service.listGroups).toHaveBeenCalledWith(ORG_A);
    expect(service.createGroup).toHaveBeenCalledWith(ORG_A, { name: 'Sales' });
    expect(service.updateGroup).toHaveBeenCalledWith(ORG_A, GROUP_ID, {
      name: 'Ops',
    });
    expect(service.deleteGroup).toHaveBeenCalledWith(ORG_A, GROUP_ID);
    expect(service.addGroupMembers).toHaveBeenCalledWith(ORG_A, GROUP_ID, [C1]);
    expect(service.removeGroupMember).toHaveBeenCalledWith(ORG_A, GROUP_ID, C1);
  });
});

describe('group body validation (global ValidationPipe settings)', () => {
  const pipe = new ValidationPipe({
    whitelist: true,
    transform: true,
    forbidNonWhitelisted: true,
  });
  const parse = (metatype: new () => object, body: unknown) =>
    pipe.transform(body, { type: 'body', metatype });

  it('trims a valid name', async () => {
    await expect(parse(CreateGroupDto, { name: '  Sales ' })).resolves.toEqual({
      name: 'Sales',
    });
  });

  it.each([
    ['missing name', {}],
    ['blank name', { name: '   ' }],
    ['non-string name', { name: 42 }],
    ['name over 120 chars', { name: 'a'.repeat(121) }],
    ['an orgId in the body', { name: 'Sales', orgId: ORG_B }],
  ])('rejects create/rename with %s', async (_label, body) => {
    for (const dto of [CreateGroupDto, UpdateGroupDto]) {
      await expect(parse(dto, body)).rejects.toBeInstanceOf(
        BadRequestException,
      );
    }
  });

  it('accepts up to 100 contact ids', async () => {
    await expect(
      parse(AddGroupMembersDto, { contactIds: Array(100).fill(C1) }),
    ).resolves.toBeDefined();
  });

  it.each([
    ['no contactIds', {}],
    ['an empty list', { contactIds: [] }],
    ['more than 100 ids', { contactIds: Array(101).fill(C1) }],
    ['an invalid id', { contactIds: [C1, 'nope'] }],
    ['an orgId in the body', { contactIds: [C1], orgId: ORG_B }],
  ])('rejects adding members with %s', async (_label, body) => {
    await expect(parse(AddGroupMembersDto, body)).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });
});

describe('ContactGroup schema', () => {
  it('has a unique { orgId, name } index', () => {
    expect(ContactGroupSchema.indexes()).toContainEqual([
      { orgId: 1, name: 1 },
      expect.objectContaining({ unique: true }),
    ]);
  });
});
