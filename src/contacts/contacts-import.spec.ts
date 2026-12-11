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

type Doc = Record<string, unknown> & { orgId: Types.ObjectId; email: string };
type Filter = { orgId: Types.ObjectId; email: { $in: string[] } };

const duplicateKeyError = () =>
  Object.assign(new Error('E11000 duplicate key'), { code: 11000 });

/**
 * An in-memory Contact model: find() honours { orgId, email: { $in } } like MongoDB,
 * and create() enforces the unique { orgId, email } index.
 */
function setup(
  seed: Array<{ orgId: string; email: string; name: string }> = [],
) {
  const db: Doc[] = seed.map((s) => ({
    _id: new Types.ObjectId(),
    orgId: new Types.ObjectId(s.orgId),
    email: s.email,
    name: s.name,
    groupIds: [],
  }));
  const model = {
    find: jest.fn((filter: Filter) => ({
      lean: () =>
        Promise.resolve(
          db.filter(
            (d) =>
              d.orgId.equals(filter.orgId) &&
              filter.email.$in.includes(d.email),
          ),
        ),
    })),
    create: jest.fn((doc: Doc) => {
      if (db.some((d) => d.orgId.equals(doc.orgId) && d.email === doc.email)) {
        return Promise.reject(duplicateKeyError());
      }
      const saved = { _id: new Types.ObjectId(), ...doc };
      db.push(saved);
      return Promise.resolve({ toObject: () => saved });
    }),
    findOneAndUpdate: jest.fn(),
    updateOne: jest.fn(),
    updateMany: jest.fn(),
  };
  const service = new ContactsService(
    model as unknown as Model<ContactDocument>,
    {} as Model<ContactGroupDocument>,
    noUsers,
  );
  const inOrg = (orgId: string) =>
    db.filter((d) => d.orgId.equals(new Types.ObjectId(orgId)));
  return { service, model, db, inOrg };
}

const csv = (...lines: string[]) => lines.join('\n');

describe('ContactsService.importCsv', () => {
  describe('valid rows', () => {
    it('imports new contacts into the caller org with lowercased emails', async () => {
      const { service, inOrg } = setup();
      const res = await service.importCsv(
        ORG_A,
        csv(
          'name,email,department',
          'Asha Rao,Asha@Example.com,Product',
          'Ravi Kumar,ravi@example.com,',
        ),
      );

      expect(res).toMatchObject({
        imported: 2,
        skipped: 0,
        invalid: 0,
        duplicates: 0,
        errors: [],
      });
      expect(inOrg(ORG_A).map((d) => d.email)).toEqual([
        'asha@example.com',
        'ravi@example.com',
      ]);
      expect(inOrg(ORG_A)[0]).toMatchObject({
        name: 'Asha Rao',
        department: 'Product',
        contactType: 'employee',
      });
      expect(res.items.map((c) => c.orgId)).toEqual([ORG_A, ORG_A]);
    });

    it('reads profile columns by header name and counts incomplete contacts', async () => {
      const { service, inOrg } = setup();
      const res = await service.importCsv(
        ORG_A,
        csv(
          'Email,Name,Designation,Timezone,City,Country,Gender',
          'asha@x.io,Asha,PM,Asia/Kolkata,Pune,India,female',
          'ravi@x.io,Ravi,,,,,',
        ),
      );
      expect(inOrg(ORG_A)[0]).toMatchObject({
        name: 'Asha',
        designation: 'PM',
        timezone: 'Asia/Kolkata',
        gender: 'female',
      });
      expect(res).toMatchObject({ imported: 2, incomplete: 1 });
    });

    it('accepts a file without a header row (name,email,department)', async () => {
      const { service } = setup();
      const res = await service.importCsv(ORG_A, 'Asha Rao,asha@x.io,Ops');
      expect(res.imported).toBe(1);
    });

    it('handles quoted cells containing commas', async () => {
      const { service, inOrg } = setup();
      await service.importCsv(
        ORG_A,
        csv('name,email', '"Rao, Asha",asha@x.io'),
      );
      expect(inOrg(ORG_A)[0].name).toBe('Rao, Asha');
    });

    it('returns zero counts for an empty file or a header only', async () => {
      const { service, model } = setup();
      for (const text of ['', '\n\n', 'name,email,department']) {
        await expect(service.importCsv(ORG_A, text)).resolves.toMatchObject({
          imported: 0,
          skipped: 0,
          invalid: 0,
          duplicates: 0,
          items: [],
        });
      }
      expect(model.create).not.toHaveBeenCalled();
    });
  });

  describe('invalid rows', () => {
    it('counts and explains rows with a missing name or a bad email, by line number', async () => {
      const { service, inOrg } = setup();
      const res = await service.importCsv(
        ORG_A,
        csv(
          'name,email',
          ',nameless@x.io', // line 2
          'No Email,', // line 3
          '', // blank lines are ignored but still numbered
          'Bad,not-an-email', // line 5
          'Half,asha@', // line 6
          `${'x'.repeat(201)},long@x.io`, // line 7
          'Good,good@x.io', // line 8
        ),
      );

      expect(res).toMatchObject({ imported: 1, invalid: 5, skipped: 0 });
      expect(res.errors).toEqual([
        { row: 2, email: 'nameless@x.io', reason: 'Name is required' },
        { row: 3, reason: 'Email is required' },
        {
          row: 5,
          email: 'not-an-email',
          reason: 'Email is not a valid email address',
        },
        {
          row: 6,
          email: 'asha@',
          reason: 'Email is not a valid email address',
        },
        {
          row: 7,
          email: 'long@x.io',
          reason: 'Name must be 200 characters or fewer',
        },
      ]);
      expect(inOrg(ORG_A).map((d) => d.email)).toEqual(['good@x.io']);
    });

    it('caps the error list at 50 but still counts every invalid row', async () => {
      const { service } = setup();
      const rows = Array.from({ length: 70 }, (_, i) => `Person ${i},bad-${i}`);
      const res = await service.importCsv(ORG_A, csv('name,email', ...rows));
      expect(res.invalid).toBe(70);
      expect(res.errors).toHaveLength(50);
    });
  });

  describe('duplicates', () => {
    it('imports a repeated email once, ignoring case, and counts the repeats', async () => {
      const { service, inOrg, model } = setup();
      const res = await service.importCsv(
        ORG_A,
        csv(
          'name,email',
          'Asha,asha@x.io',
          'Asha Again,ASHA@X.IO',
          'Asha Third, Asha@x.io ',
        ),
      );
      expect(res).toMatchObject({ imported: 1, duplicates: 2 });
      expect(inOrg(ORG_A)).toHaveLength(1);
      expect(model.create).toHaveBeenCalledTimes(1);
    });

    it('skips contacts that already exist in the org and leaves them unchanged', async () => {
      const { service, inOrg, model } = setup([
        { orgId: ORG_A, email: 'asha@x.io', name: 'Original Name' },
      ]);
      const res = await service.importCsv(
        ORG_A,
        csv('name,email', 'New Name,ASHA@x.io', 'Ravi,ravi@x.io'),
      );

      expect(res).toMatchObject({ imported: 1, skipped: 1, duplicates: 0 });
      expect(inOrg(ORG_A)).toHaveLength(2);
      expect(inOrg(ORG_A)[0].name).toBe('Original Name');
      expect(model.findOneAndUpdate).not.toHaveBeenCalled();
      expect(model.updateOne).not.toHaveBeenCalled();
      // Existing contacts are still listed so callers can select them.
      expect(res.items.map((c) => c.email).sort()).toEqual([
        'asha@x.io',
        'ravi@x.io',
      ]);
    });

    it('counts a contact created by another request in the meantime as skipped (unique index)', async () => {
      const { service, model } = setup();
      model.create.mockRejectedValueOnce(duplicateKeyError());
      const res = await service.importCsv(
        ORG_A,
        csv('name,email', 'Asha,asha@x.io'),
      );
      expect(res).toMatchObject({ imported: 0, skipped: 1 });
    });

    it('does not swallow other database errors', async () => {
      const { service, model } = setup();
      const boom = new Error('connection lost');
      model.create.mockRejectedValueOnce(boom);
      await expect(
        service.importCsv(ORG_A, csv('name,email', 'Asha,asha@x.io')),
      ).rejects.toBe(boom);
    });
  });

  describe('organisation isolation', () => {
    it('only looks up existing contacts in the caller org', async () => {
      const { service, model } = setup();
      await service.importCsv(ORG_A, csv('name,email', 'Asha,asha@x.io'));
      expect(model.find.mock.calls[0][0]).toEqual({
        orgId: new Types.ObjectId(ORG_A),
        email: { $in: ['asha@x.io'] },
      });
    });

    it('imports an email that exists only in another org, without touching that org', async () => {
      const { service, inOrg } = setup([
        { orgId: ORG_B, email: 'asha@x.io', name: 'Other Org Asha' },
      ]);
      const res = await service.importCsv(
        ORG_A,
        csv('name,email', 'Asha,asha@x.io'),
      );

      expect(res).toMatchObject({ imported: 1, skipped: 0 });
      expect(inOrg(ORG_A)).toHaveLength(1);
      expect(inOrg(ORG_B)).toEqual([
        expect.objectContaining({ name: 'Other Org Asha' }),
      ]);
      // Nothing from the other org is returned.
      expect(res.items.every((c) => c.orgId === ORG_A)).toBe(true);
    });

    it("the controller always imports into the authenticated user's org", async () => {
      const service = { importCsv: jest.fn().mockResolvedValue({}) };
      const controller = new ContactsController(
        service as unknown as ContactsService,
      );
      await controller.importCsv({ user: { orgId: ORG_A } } as never, {
        csv: 'name,email',
      });
      expect(service.importCsv).toHaveBeenCalledWith(ORG_A, 'name,email');
    });
  });
});
