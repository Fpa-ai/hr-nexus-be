import {
  ExecutionContext,
  ForbiddenException,
  INestApplication,
  RequestMethod,
  ValidationPipe,
} from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { ConfigModule } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import {
  getConnectionToken,
  getModelToken,
  MongooseModule,
} from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import * as bcrypt from 'bcryptjs';
import { Connection, Model, Types } from 'mongoose';
import request from 'supertest';
import { App } from 'supertest/types';
import type { PermissionKey } from '@pulsefeedback/shared';
import { AiService } from '../ai/ai.service';
import { AuthModule } from '../auth/auth.module';
import { PERMISSIONS_KEY, PermissionsGuard } from '../auth/permissions.guard';
import { Role, RoleDocument } from '../schemas/role.schema';
import {
  Campaign,
  CampaignDocument,
  CampaignSchema,
  Session,
  SessionDocument,
  SessionSchema,
} from '../schemas/session.schema';
import {
  SessionTemplate,
  SessionTemplateSchema,
} from '../schemas/session-template.schema';
import { User, UserDocument } from '../schemas/user.schema';
import {
  ADMIN_PERMS,
  ANALYST_PERMS,
  EMPLOYEE_PERMS,
} from '../seed/role-permission-sets';
import { CampaignsController } from './campaigns.controller';
import { CampaignsService } from './campaigns.service';

/**
 * Task 24 — campaigns:read / campaigns:write enforcement.
 *
 * Part 1 (always runs, no database): reads the REAL @RequirePermissions metadata off every route of
 * the REAL CampaignsController and runs it through the REAL PermissionsGuard. It also fails if a
 * route is ever added without a permission, or a mutation without campaigns:write.
 *
 * Part 2 (runs only when RBAC_TEST_MONGODB_URI is set, like the other RBAC integration suites):
 * real HTTP + real JwtStrategy + real PermissionsGuard + real CampaignsService against a throwaway
 * MongoDB database that is dropped afterwards. Only the AI provider is stubbed.
 */

type Route = {
  handler: keyof CampaignsController;
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  needs: PermissionKey[];
};

/** The complete, expected authorization table for the campaigns module. */
const ROUTES: Route[] = [
  { handler: 'list', method: 'GET', needs: ['campaigns:read'] },
  { handler: 'getOne', method: 'GET', needs: ['campaigns:read'] },
  { handler: 'create', method: 'POST', needs: ['campaigns:write'] },
  { handler: 'update', method: 'PATCH', needs: ['campaigns:write'] },
  { handler: 'launch', method: 'POST', needs: ['campaigns:write'] },
  {
    handler: 'generateStep1',
    method: 'POST',
    needs: ['campaigns:write', 'ai:use'],
  },
  {
    handler: 'draftMasterPrompt',
    method: 'POST',
    needs: ['campaigns:write', 'ai:use'],
  },
  {
    handler: 'draftStepName',
    method: 'POST',
    needs: ['campaigns:write', 'ai:use'],
  },
];

const METHOD_NAME: Record<number, Route['method']> = {
  [RequestMethod.GET]: 'GET',
  [RequestMethod.POST]: 'POST',
  [RequestMethod.PATCH]: 'PATCH',
  [RequestMethod.PUT]: 'PUT',
  [RequestMethod.DELETE]: 'DELETE',
};

/** The prototype method for a route, as the plain function object Nest attaches metadata to. */
function handlerOf(handler: keyof CampaignsController): object {
  return (CampaignsController.prototype as unknown as Record<string, object>)[
    handler
  ];
}

function mockContext(
  handler: keyof CampaignsController,
  permissions: PermissionKey[],
): ExecutionContext {
  return {
    getHandler: () => handlerOf(handler),
    getClass: () => CampaignsController,
    switchToHttp: () => ({ getRequest: () => ({ user: { permissions } }) }),
  } as unknown as ExecutionContext;
}

const guard = new PermissionsGuard(new Reflector());

describe('CampaignsController — route metadata vs real PermissionsGuard', () => {
  it('every route handler on the controller is covered by the table (no unprotected route can slip in)', () => {
    const proto = CampaignsController.prototype as unknown as Record<
      string,
      unknown
    >;
    const routed = Object.getOwnPropertyNames(proto).filter(
      (name) =>
        name !== 'constructor' &&
        typeof proto[name] === 'function' &&
        Reflect.getMetadata(METHOD_METADATA, proto[name] as object) !==
          undefined,
    );
    expect(routed.sort()).toEqual(ROUTES.map((r) => r.handler).sort());
  });

  it.each(ROUTES)(
    '$method $handler declares exactly $needs',
    ({ handler, method, needs }) => {
      const fn = handlerOf(handler);
      const methodId = Reflect.getMetadata(METHOD_METADATA, fn) as number;
      expect(METHOD_NAME[methodId]).toBe(method);
      expect(
        [
          ...(Reflect.getMetadata(PERMISSIONS_KEY, fn) as PermissionKey[]),
        ].sort(),
      ).toEqual([...needs].sort());
      // Reads need campaigns:read; every non-GET needs campaigns:write.
      expect(needs).toContain(
        method === 'GET' ? 'campaigns:read' : 'campaigns:write',
      );
      // And the route path is declared on the same handler (sanity: metadata is on a real route).
      expect(Reflect.getMetadata(PATH_METADATA, fn)).toBeDefined();
    },
  );

  const READS = ROUTES.filter((r) => r.method === 'GET');
  const MUTATIONS = ROUTES.filter((r) => r.method !== 'GET');

  it.each(READS)(
    'Analyst (campaigns:read) may call $handler',
    ({ handler }) => {
      expect(guard.canActivate(mockContext(handler, ANALYST_PERMS))).toBe(true);
    },
  );

  it.each(MUTATIONS)(
    'Analyst (no campaigns:write) is blocked with 403 from $method $handler',
    ({ handler }) => {
      expect(() =>
        guard.canActivate(mockContext(handler, ANALYST_PERMS)),
      ).toThrow(ForbiddenException);
    },
  );

  it.each(ROUTES)(
    'campaigns:write alone does not unlock $handler unless it only needs write',
    ({ handler, needs }) => {
      const run = () =>
        guard.canActivate(mockContext(handler, ['campaigns:write']));
      if (needs.every((p) => p === 'campaigns:write')) {
        expect(run()).toBe(true);
      } else {
        expect(run).toThrow(ForbiddenException);
      }
    },
  );

  it.each(READS)(
    'campaigns:write without campaigns:read is blocked from $handler',
    ({ handler }) => {
      expect(() =>
        guard.canActivate(mockContext(handler, ['campaigns:write'])),
      ).toThrow(ForbiddenException);
    },
  );

  it.each(ROUTES)(
    'Employee and permission-less users are blocked from $handler',
    ({ handler }) => {
      expect(() =>
        guard.canActivate(mockContext(handler, EMPLOYEE_PERMS)),
      ).toThrow(ForbiddenException);
      expect(() => guard.canActivate(mockContext(handler, []))).toThrow(
        ForbiddenException,
      );
    },
  );

  it.each(ROUTES)('Admin may call $handler', ({ handler }) => {
    expect(guard.canActivate(mockContext(handler, ADMIN_PERMS))).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------
// Part 2: real HTTP + real Mongo
// ---------------------------------------------------------------------------------------------

const BASE_URI = process.env.RBAC_TEST_MONGODB_URI;
const suite = BASE_URI ? describe : describe.skip;

suite(
  'Campaigns authorization — HTTP integration (real JWT, guards, service, MongoDB)',
  () => {
    const dbName = `hrnexus_rbac_test_${Math.random().toString(36).slice(2, 10)}`;
    let app: INestApplication<App>;
    let connection: Connection;
    let campaigns: Model<CampaignDocument>;
    let sessions: Model<SessionDocument>;
    let service: CampaignsService;
    let jwt: JwtService;

    const orgA = new Types.ObjectId();
    const orgB = new Types.ObjectId();
    const tokens: Record<string, string> = {};
    const ai = {
      draftMasterPrompt: jest.fn(),
      draftStepName: jest.fn(),
    };

    let campaignA = '';
    let campaignB = '';

    const authed = (r: request.Test, who?: string) =>
      who ? r.set('Authorization', `Bearer ${tokens[who]}`) : r;
    const get = (p: string, who?: string) =>
      authed(request(app.getHttpServer()).get(p), who);
    const post = (p: string, body: object, who?: string) =>
      authed(request(app.getHttpServer()).post(p).send(body), who);
    const patch = (p: string, body: object, who?: string) =>
      authed(request(app.getHttpServer()).patch(p).send(body), who);
    const del = (p: string, who?: string) =>
      authed(request(app.getHttpServer()).delete(p), who);

    const newCampaign = (title: string) => ({
      title,
      type: 'independent',
      objective: 'Understand engagement',
      sessionCount: 1,
    });

    beforeAll(async () => {
      process.env.JWT_ACCESS_SECRET = 'test-only-access-secret';
      process.env.JWT_REFRESH_SECRET = 'test-only-refresh-secret';
      const moduleRef = await Test.createTestingModule({
        imports: [
          ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
          MongooseModule.forRoot(`${BASE_URI}/${dbName}`),
          MongooseModule.forFeature([
            { name: Campaign.name, schema: CampaignSchema },
            { name: Session.name, schema: SessionSchema },
            { name: SessionTemplate.name, schema: SessionTemplateSchema },
          ]),
          AuthModule,
        ],
        controllers: [CampaignsController],
        providers: [CampaignsService, { provide: AiService, useValue: ai }],
      }).compile();
      app = moduleRef.createNestApplication();
      app.setGlobalPrefix('api');
      app.useGlobalPipes(
        new ValidationPipe({
          whitelist: true,
          transform: true,
          forbidNonWhitelisted: true,
        }),
      );
      await app.init();
      connection = app.get<Connection>(getConnectionToken());
      campaigns = app.get(getModelToken(Campaign.name));
      sessions = app.get(getModelToken(Session.name));
      service = app.get(CampaignsService);
      jwt = app.get(JwtService);
      const roles = app.get<Model<RoleDocument>>(getModelToken(Role.name));
      const users = app.get<Model<UserDocument>>(getModelToken(User.name));

      const hash = await bcrypt.hash('test-password-123', 4);
      const mk = async (
        org: Types.ObjectId,
        key: string,
        permissions: PermissionKey[],
      ) => {
        const role = await roles.create({
          orgId: org,
          name: `role-${key}`,
          permissions: permissions,
        });
        const user = await users.create({
          orgId: org,
          email: `${key}@test.local`,
          name: key,
          passwordHash: hash,
          roleId: role._id,
          locale: 'en',
        });
        tokens[key] = jwt.sign({ sub: String(user._id) });
      };
      await mk(orgA, 'admin', ADMIN_PERMS);
      await mk(orgA, 'analyst', ANALYST_PERMS);
      await mk(orgA, 'readonly', ['campaigns:read']);
      // write + ai:use but NO campaigns:read
      await mk(orgA, 'writeonly', ['campaigns:write', 'ai:use']);
      // write but neither read nor ai:use
      await mk(orgA, 'writenoai', ['campaigns:write']);
      await mk(orgA, 'employee', EMPLOYEE_PERMS);
      await mk(orgB, 'adminb', ADMIN_PERMS);

      campaignA = (
        (
          await post(
            '/api/campaigns',
            newCampaign('Org A program'),
            'admin',
          ).expect(201)
        ).body as { id: string }
      ).id;
      campaignB = (
        (
          await post(
            '/api/campaigns',
            newCampaign('Org B secret'),
            'adminb',
          ).expect(201)
        ).body as { id: string }
      ).id;
    });

    afterAll(async () => {
      if (connection && connection.name.startsWith('hrnexus_rbac_test_')) {
        await connection.dropDatabase(); // only ever the throwaway DB created above
      }
      await app?.close();
    });

    beforeEach(() => {
      jest.clearAllMocks();
    });

    const snapshot = async (id: string) =>
      JSON.stringify(await campaigns.findById(id).lean());

    describe('reads (campaigns:read)', () => {
      it('TEST 1: user with campaigns:read gets 200 and only their own org', async () => {
        const res = await get('/api/campaigns', 'admin').expect(200);
        const titles = (res.body as { items: { title: string }[] }).items.map(
          (c) => c.title,
        );
        expect(titles).toContain('Org A program');
        expect(titles).not.toContain('Org B secret');
      });

      it('TEST 2: user without campaigns:read gets 403 on the list', async () => {
        for (const who of ['writeonly', 'writenoai', 'employee']) {
          const res = await get('/api/campaigns', who).expect(403);
          expect(JSON.stringify(res.body)).not.toContain('Org A program');
        }
      });

      it('TEST 5: Analyst (read, no write) can list and open a campaign', async () => {
        await get('/api/campaigns', 'analyst').expect(200);
        const res = await get(`/api/campaigns/${campaignA}`, 'analyst').expect(
          200,
        );
        expect((res.body as { id: string }).id).toBe(campaignA);
      });

      it('GET :id without campaigns:read is 403 and exposes nothing', async () => {
        const res = await get(
          `/api/campaigns/${campaignA}`,
          'writeonly',
        ).expect(403);
        expect(JSON.stringify(res.body)).not.toContain('Org A program');
      });

      it('TEST 12: campaigns:write without campaigns:read cannot read', async () => {
        await get('/api/campaigns', 'writeonly').expect(403);
        await get(`/api/campaigns/${campaignA}`, 'writeonly').expect(403);
      });
    });

    describe('create (campaigns:write)', () => {
      it('TEST 3: user with campaigns:write creates a campaign (201) in their own org', async () => {
        const before = await campaigns.countDocuments({ orgId: orgA });
        const res = await post(
          '/api/campaigns',
          newCampaign('Created by admin'),
          'admin',
        ).expect(201);
        expect(await campaigns.countDocuments({ orgId: orgA })).toBe(
          before + 1,
        );
        const stored = await campaigns
          .findById((res.body as { id: string }).id)
          .lean();
        expect(String(stored?.orgId)).toBe(String(orgA));
      });

      it('a client-supplied orgId is rejected, never trusted', async () => {
        const before = await campaigns.countDocuments({});
        await post(
          '/api/campaigns',
          { ...newCampaign('Sneaky'), orgId: String(orgB) },
          'admin',
        ).expect(400);
        expect(await campaigns.countDocuments({})).toBe(before);
      });

      it('TEST 4 + 6: users without campaigns:write (incl. Analyst) get 403 and nothing is created', async () => {
        const createSpy = jest.spyOn(service, 'create');
        const campaignsBefore = await campaigns.countDocuments({});
        const sessionsBefore = await sessions.countDocuments({});
        for (const who of ['analyst', 'readonly', 'employee']) {
          await post(
            '/api/campaigns',
            newCampaign(`Denied ${who}`),
            who,
          ).expect(403);
        }
        expect(createSpy).not.toHaveBeenCalled();
        expect(await campaigns.countDocuments({})).toBe(campaignsBefore);
        expect(await sessions.countDocuments({})).toBe(sessionsBefore);
        expect(await campaigns.countDocuments({ title: /^Denied / })).toBe(0);
        createSpy.mockRestore();
      });

      it('permission is checked before body validation: an invalid body from a denied user is still 403', async () => {
        await post('/api/campaigns', { nope: true }, 'analyst').expect(403);
      });
    });

    describe('update (campaigns:write)', () => {
      it('TEST 7: Analyst PATCH is 403 and the document is untouched', async () => {
        const updateSpy = jest.spyOn(service, 'update');
        const before = await snapshot(campaignA);
        await patch(
          `/api/campaigns/${campaignA}`,
          { title: 'Hacked' },
          'analyst',
        ).expect(403);
        await patch(
          `/api/campaigns/${campaignA}`,
          { title: 'Hacked' },
          'readonly',
        ).expect(403);
        expect(updateSpy).not.toHaveBeenCalled();
        expect(await snapshot(campaignA)).toBe(before);
        updateSpy.mockRestore();
      });

      it('PUT is not an existing route (404) and changes nothing', async () => {
        const before = await snapshot(campaignA);
        await request(app.getHttpServer())
          .put(`/api/campaigns/${campaignA}`)
          .set('Authorization', `Bearer ${tokens.analyst}`)
          .send({ title: 'Hacked' })
          .expect(404);
        expect(await snapshot(campaignA)).toBe(before);
      });

      it('a writer can update their own campaign', async () => {
        const res = await patch(
          `/api/campaigns/${campaignA}`,
          { title: 'Org A renamed' },
          'admin',
        ).expect(200);
        expect((res.body as { title: string }).title).toBe('Org A renamed');
        await patch(
          `/api/campaigns/${campaignA}`,
          { title: 'Org A program' },
          'admin',
        ).expect(200);
      });
    });

    describe('delete', () => {
      it('TEST 8: the campaigns module has no DELETE route — nothing can delete a campaign, and nothing is removed', async () => {
        const total = await campaigns.countDocuments({});
        await del(`/api/campaigns/${campaignA}`, 'analyst').expect(404);
        await del(`/api/campaigns/${campaignA}`, 'admin').expect(404);
        await del(`/api/campaigns/${campaignB}`, 'admin').expect(404);
        expect(await campaigns.countDocuments({})).toBe(total);
        expect(await campaigns.findById(campaignA).lean()).not.toBeNull();
        expect(await campaigns.findById(campaignB).lean()).not.toBeNull();
      });
    });

    describe('launch and other mutations (campaigns:write)', () => {
      it('TEST 11: reader (Analyst) cannot launch; status is unchanged and business logic never runs', async () => {
        const launchSpy = jest.spyOn(service, 'launch');
        const before = await snapshot(campaignA);
        await post(`/api/campaigns/${campaignA}/launch`, {}, 'analyst').expect(
          403,
        );
        await post(`/api/campaigns/${campaignA}/launch`, {}, 'readonly').expect(
          403,
        );
        expect(launchSpy).not.toHaveBeenCalled();
        expect(await snapshot(campaignA)).toBe(before);
        launchSpy.mockRestore();
      });

      it('Analyst cannot use the AI mutation endpoints; the AI provider is never called', async () => {
        await post(
          '/api/campaigns/ai/master-prompt',
          { description: 'x', sessionType: 'survey' },
          'analyst',
        ).expect(403);
        await post(
          '/api/campaigns/ai/step-name',
          { masterPrompt: 'x' },
          'analyst',
        ).expect(403);
        await post(
          `/api/campaigns/${campaignA}/generate-step-1`,
          {},
          'analyst',
        ).expect(403);
        expect(ai.draftMasterPrompt).not.toHaveBeenCalled();
        expect(ai.draftStepName).not.toHaveBeenCalled();
      });

      it('campaigns:write without ai:use is still 403 on the AI endpoints (both permissions are required)', async () => {
        const genSpy = jest.spyOn(service, 'generateStep1');
        await post(
          `/api/campaigns/${campaignA}/generate-step-1`,
          {},
          'writenoai',
        ).expect(403);
        await post(
          '/api/campaigns/ai/master-prompt',
          { description: 'x', sessionType: 'survey' },
          'writenoai',
        ).expect(403);
        expect(genSpy).not.toHaveBeenCalled();
        expect(ai.draftMasterPrompt).not.toHaveBeenCalled();
        genSpy.mockRestore();
      });
    });

    describe('authentication (401, distinct from 403)', () => {
      it('TEST 9: unauthenticated requests get 401 on every campaigns endpoint', async () => {
        await get('/api/campaigns').expect(401);
        await get(`/api/campaigns/${campaignA}`).expect(401);
        await post('/api/campaigns', newCampaign('anon')).expect(401);
        await patch(`/api/campaigns/${campaignA}`, { title: 'anon' }).expect(
          401,
        );
        await post(`/api/campaigns/${campaignA}/launch`, {}).expect(401);
        await post(`/api/campaigns/${campaignA}/generate-step-1`, {}).expect(
          401,
        );
        await post('/api/campaigns/ai/master-prompt', {}).expect(401);
        await post('/api/campaigns/ai/step-name', {}).expect(401);
        expect(await campaigns.countDocuments({ title: 'anon' })).toBe(0);
      });

      it('an invalid or tampered token is 401, not 403', async () => {
        await request(app.getHttpServer())
          .get('/api/campaigns')
          .set('Authorization', 'Bearer not-a-real-token')
          .expect(401);
      });
    });

    describe('organization isolation is preserved alongside the permission guards', () => {
      it('TEST 10: a fully-permitted Org A admin cannot read, update or launch an Org B campaign', async () => {
        const before = await snapshot(campaignB);
        const read = await get(`/api/campaigns/${campaignB}`, 'admin').expect(
          404,
        );
        expect(JSON.stringify(read.body)).not.toContain('Org B secret');
        await patch(
          `/api/campaigns/${campaignB}`,
          { title: 'Stolen' },
          'admin',
        ).expect(404);
        await patch(
          `/api/campaigns/${campaignB}`,
          { status: 'archived' },
          'admin',
        ).expect(404);
        await post(`/api/campaigns/${campaignB}/launch`, {}, 'admin').expect(
          404,
        );
        await post(
          `/api/campaigns/${campaignB}/generate-step-1`,
          {},
          'admin',
        ).expect(404);
        expect(await snapshot(campaignB)).toBe(before);
      });

      it("Analyst reads are org-scoped too: Org B's campaign is invisible", async () => {
        await get(`/api/campaigns/${campaignB}`, 'analyst').expect(404);
        const list = await get('/api/campaigns', 'analyst').expect(200);
        expect(JSON.stringify(list.body)).not.toContain('Org B secret');
      });

      it('Org B sees only its own campaign', async () => {
        const list = await get('/api/campaigns', 'adminb').expect(200);
        const titles = (list.body as { items: { title: string }[] }).items.map(
          (c) => c.title,
        );
        expect(titles).toEqual(['Org B secret']);
      });
    });
  },
);
