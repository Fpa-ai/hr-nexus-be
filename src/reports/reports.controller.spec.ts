import { CanActivate, ExecutionContext, INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { PermissionsGuard } from '../auth/permissions.guard';
import { ReportsController } from './reports.controller';
import { ReportsService } from './reports.service';

/** Real controller + real PermissionsGuard + real validation pipe; the service is a spy. */
class HeaderAuthGuard implements CanActivate {
  canActivate(ctx: ExecutionContext) {
    const req = ctx.switchToHttp().getRequest();
    req.user = {
      userId: 'user-1',
      orgId: 'org-1',
      permissions: String(req.headers['x-perms'] ?? '').split(',').filter(Boolean),
    };
    return true;
  }
}

describe('ReportsController', () => {
  let app: INestApplication<App>;
  const service = { generate: jest.fn(), getForSession: jest.fn() };

  beforeEach(async () => {
    service.generate.mockReset().mockResolvedValue({ id: 'r1', version: 1 });
    service.getForSession.mockReset().mockResolvedValue({ id: 'r1', version: 1 });
    const moduleRef = await Test.createTestingModule({
      controllers: [ReportsController],
      providers: [{ provide: ReportsService, useValue: service }],
    })
      .overrideGuard(JwtAuthGuard)
      .useClass(HeaderAuthGuard)
      .compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }));
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  const post = (perms: string, body: object = {}) =>
    request(app.getHttpServer()).post('/sessions/abc/generate-report').set('x-perms', perms).send(body);

  it('POST generates for sessions:write + reports:read, scoped to the caller org', async () => {
    const res = await post('sessions:write,reports:read').expect(201);
    expect(res.body).toEqual({ id: 'r1', version: 1 });
    expect(service.generate).toHaveBeenCalledWith({ userId: 'user-1', orgId: 'org-1' }, 'abc', {
      reportTemplateId: null,
    });
  });

  it('POST passes a valid reportTemplateId override through', async () => {
    const id = '64b7f0c2a1b2c3d4e5f60718';
    await post('sessions:write,reports:read', { reportTemplateId: id }).expect(201);
    expect(service.generate.mock.calls[0][2]).toEqual({ reportTemplateId: id });
  });

  it.each([
    ['an analyst (read-only)', 'sessions:read,reports:read'],
    ['a writer who cannot read reports', 'sessions:write'],
    ['no permissions', ''],
  ])('POST is 403 for %s', async (_n, perms) => {
    await post(perms).expect(403);
    expect(service.generate).not.toHaveBeenCalled();
  });

  it('POST rejects a malformed template id and unknown fields with 400', async () => {
    await post('sessions:write,reports:read', { reportTemplateId: 'nope' }).expect(400);
    await post('sessions:write,reports:read', { extra: 1 }).expect(400);
    expect(service.generate).not.toHaveBeenCalled();
  });

  it('GET returns the stored report for reports:read and 403 without it', async () => {
    const ok = await request(app.getHttpServer())
      .get('/sessions/abc/report')
      .set('x-perms', 'reports:read')
      .expect(200);
    expect(ok.body.id).toBe('r1');
    expect(service.getForSession).toHaveBeenCalledWith('org-1', 'abc');

    await request(app.getHttpServer()).get('/sessions/abc/report').set('x-perms', 'sessions:read').expect(403);
  });
});
