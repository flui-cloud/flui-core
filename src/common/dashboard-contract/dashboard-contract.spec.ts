import { Controller, Get, INestApplication, Post } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import {
  DASHBOARD_CONTRACT_HEADER,
  DashboardContractModule,
  OLDEST_DASHBOARD,
  refuseOldDashboard,
} from './dashboard-contract.module';

let made = 0;

@Controller('things')
class ThingsController {
  @Get() read() {
    return [];
  }
  @Post() make() {
    return { made: ++made };
  }
}

describe('a page left open across an update', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const built = await Test.createTestingModule({
      imports: [DashboardContractModule],
      controllers: [ThingsController],
    }).compile();
    app = built.createNestApplication();
    await app.init();
  });

  afterAll(() => app.close());

  it('may read, and changes nothing', async () => {
    const old = { [DASHBOARD_CONTRACT_HEADER]: String(OLDEST_DASHBOARD - 1) };
    const server = app.getHttpServer();
    await request(server).get('/things').set(old).expect(200);
    const refused = await request(server).post('/things').set(old).expect(409);
    expect(refused.body.code).toBe('DASHBOARD_OUTDATED');
    expect(made).toBe(0);
  });

  it('is told apart from the current page and from everything else', () => {
    const post =
      (sent?: string, more = {}, path = '/api/v1/things') =>
      () =>
        refuseOldDashboard(2, {
          method: 'POST',
          path,
          headers: {
            ...(sent ? { [DASHBOARD_CONTRACT_HEADER]: sent } : {}),
            ...more,
          },
        });
    expect(post('2')).not.toThrow();
    expect(post('3')).not.toThrow();
    expect(post()).not.toThrow();
    expect(post('1')).toThrow();
    expect(post('nonsense')).toThrow();
    const cookie = { cookie: 'flui_web=abc' };
    expect(post(undefined, cookie)).toThrow();
    expect(post('2', cookie)).not.toThrow();
  });

  it.each([
    '/api/v1/auth/web-session/end',
    '/api/v1/device-setup/finish',
    '/api/v1/auth/web-session/password',
    '/api/v1/account/sessions',
    '/api/v1/account/sessions/s1',
    '/api/v1/account/notifications/s1',
  ])('may still give access up or get it back at %s', (path) => {
    const old = {
      method: 'DELETE',
      path,
      headers: { [DASHBOARD_CONTRACT_HEADER]: '0' },
    };
    expect(() => refuseOldDashboard(2, old)).not.toThrow();
    expect(() =>
      refuseOldDashboard(2, { ...old, path: `${path}/more/of/it` }),
    ).toThrow();
  });
});
