import { CanActivate, ExecutionContext, INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Types } from 'mongoose';
import request from 'supertest';
import type { App } from 'supertest/types';
import { AuthService } from '../auth/auth.service';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { PermissionsGuard } from '../auth/permissions.guard';
import { SessionsController } from './sessions.controller';
import { SessionsService } from './sessions.service';

/**
 * PATCH /api/sessions/:id persists blockedTopics (normalized) and GET returns it — through the real
 * controller, the real ValidationPipe/DTO and the real SessionsService over an in-memory model.
 */

const ORG = new Types.ObjectId();
const SESSION_ID = new Types.ObjectId();

class FakeAuthGuard implements CanActivate {
  canActivate(ctx: ExecutionContext) {
    ctx.switchToHttp().getRequest().user = {
      userId: new Types.ObjectId().toString(),
      orgId: ORG.toString(),
      permissions: ['sessions:read', 'sessions:write'],
    };
    return true;
  }
}

function makeSessionModel() {
  const doc: Record<string, unknown> = {
    _id: SESSION_ID,
    orgId: ORG,
    title: 'Check-in',
    type: 'one_on_one',
    status: 'draft',
    startAt: null,
    endAt: null,
    createdBy: new Types.ObjectId(),
    createdByName: 'HR',
    campaignId: null,
    progress: { invited: 0, completed: 0, percent: 0, health: 'no_schedule' },
    favorite: false,
    topics: [],
    wizardStep: 'verify',
    entryMode: 'blank',
    participantIds: [],
    assignedUserIds: [],
    invitation: { subject: '', header: '', body: '' },
    engagementMetrics: [],
    knowledgeCollectionIds: [],
    // legacy draft: no blockedTopics field at all
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  const chain = (value: unknown) => ({ lean: async () => value });
  return {
    findOne: jest.fn(() => chain({ ...doc })),
    findOneAndUpdate: jest.fn((_filter: unknown, update: { $set: Record<string, unknown> }) => {
      Object.assign(doc, update.$set);
      return chain({ ...doc });
    }),
  };
}

describe('PATCH/GET /sessions/:id — blockedTopics', () => {
  let app: INestApplication<App>;

  beforeEach(async () => {
    const model = makeSessionModel();
    const service = new SessionsService(
      model as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    const moduleRef = await Test.createTestingModule({
      controllers: [SessionsController],
      providers: [
        { provide: SessionsService, useValue: service },
        { provide: AuthService, useValue: {} },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useClass(FakeAuthGuard)
      .overrideGuard(PermissionsGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }));
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  const url = `/sessions/${SESSION_ID.toString()}`;

  it('defaults to [] for a draft that predates the field', async () => {
    const res = await request(app.getHttpServer()).get(url).expect(200);
    expect(res.body.blockedTopics).toEqual([]);
  });

  it('persists blockedTopics (trimmed, deduplicated) and returns them on GET', async () => {
    const patch = await request(app.getHttpServer())
      .patch(url)
      .send({ blockedTopics: ['  Compensation ', 'compensation', 'Union   organizing', ''] })
      .expect(200);
    expect(patch.body.blockedTopics).toEqual(['Compensation', 'Union organizing']);

    const get = await request(app.getHttpServer()).get(url).expect(200);
    expect(get.body.blockedTopics).toEqual(['Compensation', 'Union organizing']);
  });

  it('an unrelated PATCH leaves the saved blockedTopics untouched', async () => {
    await request(app.getHttpServer()).patch(url).send({ blockedTopics: ['Medical details'] }).expect(200);
    await request(app.getHttpServer()).patch(url).send({ title: 'Renamed' }).expect(200);
    const get = await request(app.getHttpServer()).get(url).expect(200);
    expect(get.body.title).toBe('Renamed');
    expect(get.body.blockedTopics).toEqual(['Medical details']);
  });

  it('can clear the list with []', async () => {
    await request(app.getHttpServer()).patch(url).send({ blockedTopics: ['x'] }).expect(200);
    const res = await request(app.getHttpServer()).patch(url).send({ blockedTopics: [] }).expect(200);
    expect(res.body.blockedTopics).toEqual([]);
  });

  it('rejects more than 20 items, over-long items and non-strings with 400', async () => {
    const http = () => request(app.getHttpServer()).patch(url);
    await http().send({ blockedTopics: Array.from({ length: 21 }, (_, i) => `t${i}`) }).expect(400);
    await http().send({ blockedTopics: ['x'.repeat(81)] }).expect(400);
    await http().send({ blockedTopics: [123] }).expect(400);
    await http().send({ blockedTopics: 'compensation' }).expect(400);
  });
});
