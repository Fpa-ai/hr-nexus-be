import { BadRequestException } from '@nestjs/common';
import { Model, Types } from 'mongoose';
import type {
  ContactDocument,
  ContactGroupDocument,
} from '../schemas/contact.schema';
import { ContactsController } from './contacts.controller';
import { ContactsService } from './contacts.service';
import { noUsers } from './linked-users.fixture';

const ORG_A = '64b000000000000000000001';
const ORG_B = '64b000000000000000000002';

function contactDoc(name: string, email: string, orgId = ORG_A) {
  return {
    _id: new Types.ObjectId(),
    orgId: new Types.ObjectId(orgId),
    name,
    email,
    department: null,
    groupIds: [],
    contactType: 'employee',
    createdAt: new Date('2026-01-01T00:00:00Z'),
  };
}

type Filter = Record<string, unknown>;

/** A Contact model stub that records the filters and query chain it receives. */
function setup(docs: unknown[] = [], total = docs.length) {
  const query = {
    sort: jest.fn().mockReturnThis(),
    skip: jest.fn().mockReturnThis(),
    limit: jest.fn().mockReturnThis(),
    lean: jest.fn().mockResolvedValue(docs),
  };
  const model = {
    find: jest.fn<typeof query, [Filter]>().mockReturnValue(query),
    countDocuments: jest
      .fn<Promise<number>, [Filter]>()
      .mockResolvedValue(total),
  };
  const service = new ContactsService(
    model as unknown as Model<ContactDocument>,
    {} as Model<ContactGroupDocument>,
    noUsers,
  );
  const findFilter = () => model.find.mock.calls[0][0];
  const countFilter = () => model.countDocuments.mock.calls[0][0];
  return { service, model, query, findFilter, countFilter };
}

type Pattern = { $regex: string; $options: string };
const regexOf = (p: Pattern) => new RegExp(p.$regex, p.$options);

describe('ContactsService.listContacts', () => {
  describe('pagination', () => {
    it('defaults to page 1 with 20 per page', async () => {
      const { service, query } = setup([], 0);
      const res = await service.listContacts(ORG_A);

      expect(query.skip).toHaveBeenCalledWith(0);
      expect(query.limit).toHaveBeenCalledWith(20);
      expect(res).toEqual({
        items: [],
        page: 1,
        limit: 20,
        total: 0,
        totalPages: 0,
      });
    });

    it('applies a custom page and limit', async () => {
      const { service, query } = setup([contactDoc('Asha', 'asha@x.io')], 45);
      const res = await service.listContacts(ORG_A, { page: 3, limit: 10 });

      expect(query.skip).toHaveBeenCalledWith(20);
      expect(query.limit).toHaveBeenCalledWith(10);
      expect(res).toMatchObject({
        page: 3,
        limit: 10,
        total: 45,
        totalPages: 5,
      });
      expect(res.items).toHaveLength(1);
      expect(res.items[0]).toMatchObject({ name: 'Asha', orgId: ORG_A });
    });

    it('caps the limit at 100 even when called without DTO validation', async () => {
      const { service, query } = setup([], 0);
      const res = await service.listContacts(ORG_A, { limit: 5000 });

      expect(query.limit).toHaveBeenCalledWith(100);
      expect(res.limit).toBe(100);
    });

    it('returns an empty page past the end without failing', async () => {
      const { service } = setup([], 3);
      const res = await service.listContacts(ORG_A, { page: 9, limit: 2 });
      expect(res).toMatchObject({
        items: [],
        page: 9,
        total: 3,
        totalPages: 2,
      });
    });

    it('sorts by name with _id as a tie-breaker so pages are stable', async () => {
      const { service, query } = setup();
      await service.listContacts(ORG_A);
      expect(query.sort).toHaveBeenCalledWith({ name: 1, _id: 1 });
    });
  });

  describe('search', () => {
    it('matches name or email case-insensitively', async () => {
      const { service, findFilter } = setup();
      await service.listContacts(ORG_A, { search: 'Asha' });

      const pattern = { $regex: 'Asha', $options: 'i' };
      expect(findFilter().$or).toEqual([{ name: pattern }, { email: pattern }]);
    });

    it('finds a contact by name regardless of case', async () => {
      const { service, findFilter } = setup();
      await service.listContacts(ORG_A, { search: 'aSHa rAO' });

      const [byName] = findFilter().$or as Array<{ name: Pattern }>;
      expect(regexOf(byName.name).test('Asha Rao')).toBe(true);
      expect(regexOf(byName.name).test('Ravi Kumar')).toBe(false);
    });

    it('finds a contact by email regardless of case', async () => {
      const { service, findFilter } = setup();
      await service.listContacts(ORG_A, { search: 'ASHA@Example.COM' });

      const [, byEmail] = findFilter().$or as Array<{ email: Pattern }>;
      expect(regexOf(byEmail.email).test('asha@example.com')).toBe(true);
      // The "." is literal, so it must not match an arbitrary character.
      expect(regexOf(byEmail.email).test('asha@exampleXcom')).toBe(false);
    });

    it('escapes regex metacharacters so input is matched literally', async () => {
      const { service, findFilter } = setup();
      await service.listContacts(ORG_A, { search: '(a+)+$' });

      const [byName] = findFilter().$or as Array<{ name: Pattern }>;
      expect(byName.name.$regex).toBe('\\(a\\+\\)\\+\\$');
    });

    it('ignores a blank search', async () => {
      const { service, findFilter } = setup();
      await service.listContacts(ORG_A, { search: '   ' });
      expect(findFilter().$or).toBeUndefined();
    });

    it('combines with pagination and counts only matching contacts', async () => {
      const { service, query, findFilter, countFilter } = setup(
        [contactDoc('Asha', 'asha@x.io')],
        7,
      );
      const res = await service.listContacts(ORG_A, {
        search: 'asha',
        page: 2,
        limit: 5,
      });

      expect(query.skip).toHaveBeenCalledWith(5);
      expect(query.limit).toHaveBeenCalledWith(5);
      expect(countFilter()).toEqual(findFilter());
      expect(res).toMatchObject({ page: 2, limit: 5, total: 7, totalPages: 2 });
    });
  });

  describe('organisation isolation', () => {
    it('scopes both the page query and the count query to the given orgId', async () => {
      const { service, findFilter, countFilter } = setup();
      await service.listContacts(ORG_A, { search: 'asha', page: 2 });

      expect(findFilter().orgId).toEqual(new Types.ObjectId(ORG_A));
      expect(countFilter().orgId).toEqual(new Types.ObjectId(ORG_A));
    });

    it('keeps the org filter when filtering by group', async () => {
      const groupId = '64b0000000000000000000aa';
      const { service, findFilter, countFilter } = setup();
      await service.listContacts(ORG_A, { groupId });

      for (const filter of [findFilter(), countFilter()]) {
        expect(filter.orgId).toEqual(new Types.ObjectId(ORG_A));
        expect(filter.groupIds).toEqual(new Types.ObjectId(groupId));
      }
    });

    it('keeps the org filter at the top level when searching', async () => {
      const { service, findFilter } = setup();
      await service.listContacts(ORG_A, { search: 'x' });

      // orgId sits beside $or (ANDed), never inside it where it could be bypassed.
      const filter = findFilter();
      expect(filter.orgId).toEqual(new Types.ObjectId(ORG_A));
      for (const clause of filter.$or as Filter[]) {
        expect(clause).not.toHaveProperty('orgId');
      }
    });

    it('ignores an orgId smuggled into the query object', async () => {
      const { service, findFilter, countFilter } = setup();
      await service.listContacts(ORG_A, { orgId: ORG_B } as never);

      expect(findFilter().orgId).toEqual(new Types.ObjectId(ORG_A));
      expect(countFilter().orgId).toEqual(new Types.ObjectId(ORG_A));
    });

    it('rejects an invalid groupId with 400 instead of a server error', async () => {
      const { service } = setup();
      await expect(
        service.listContacts(ORG_A, { groupId: 'bad' }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('ids (selected recipients)', () => {
    const SELECTED = ['64b0000000000000000000a1', '64b0000000000000000000a2'];

    it('resolves the given ids through the org-scoped findByIds', async () => {
      const docs = [
        contactDoc('Zara', 'zara@x.io'),
        contactDoc('Yusuf', 'y@x.io'),
      ];
      const { service, model, findFilter } = setup(docs);
      const res = await service.listContacts(ORG_A, { ids: SELECTED });

      expect(findFilter()).toEqual({
        orgId: new Types.ObjectId(ORG_A),
        _id: { $in: SELECTED.map((id) => new Types.ObjectId(id)) },
      });
      // A direct lookup: no paging, so contacts beyond any page still resolve.
      expect(model.countDocuments).not.toHaveBeenCalled();
      expect(res).toMatchObject({
        page: 1,
        limit: 2,
        total: 2,
        totalPages: 1,
      });
      expect(res.items.map((c) => c.name)).toEqual(['Zara', 'Yusuf']);
    });

    it("omits ids that belong to another org (the DB filter doesn't return them)", async () => {
      // Only one of the two ids matches orgId in the DB, so only one doc comes back.
      const { service, findFilter } = setup([contactDoc('Zara', 'zara@x.io')]);
      const res = await service.listContacts(ORG_A, { ids: SELECTED });

      expect(findFilter().orgId).toEqual(new Types.ObjectId(ORG_A));
      expect(res.items).toHaveLength(1);
      expect(res.total).toBe(1);
    });

    it.each([
      ['page', { page: 2 }],
      ['limit', { limit: 5 }],
      ['search', { search: 'a' }],
      ['groupId', { groupId: '64b0000000000000000000aa' }],
    ])('rejects ids combined with %s', async (_label, extra) => {
      const { service, model } = setup();
      await expect(
        service.listContacts(ORG_A, { ids: SELECTED, ...extra }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(model.find).not.toHaveBeenCalled();
    });
  });
});

describe('ContactsController.list', () => {
  it("always passes the authenticated user's orgId to the service", async () => {
    const service = {
      listContacts: jest.fn().mockResolvedValue({ items: [] }),
    };
    const controller = new ContactsController(
      service as unknown as ContactsService,
    );
    const query = { page: 2, limit: 10, search: 'asha' };

    await controller.list({ user: { orgId: ORG_A } } as never, query);

    expect(service.listContacts).toHaveBeenCalledWith(ORG_A, query);
  });
});
