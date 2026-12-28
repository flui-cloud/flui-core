/* eslint-disable sonarjs/assertions-in-tests --
   The assertion here is supertest's own `.expect(status)`. */
jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));

import { INestApplication, ValidationPipe } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import * as request from 'supertest';
import { IamGroupEntity } from '../../iam/entities/iam-group.entity';
import { IamRoleBindingEntity } from '../../iam/entities/iam-role-binding.entity';
import { PermissionsGuard } from '../../iam/guards/permissions.guard';
import { SectionAccessGuard } from '../../iam/guards/section-access.guard';
import { POLICY_ENGINE } from '../../iam/interfaces/policy-engine.interface';
import { accessGrantsChanged } from '../../iam/services/access-grants-changed';
import { PolicyEngineService } from '../../iam/services/policy-engine.service';
import { StackInstanceSettingsService } from '../services/stack-instance-settings.service';
import { StackInstanceSettingsController } from './stack-instance-settings.controller';

const person = { userId: 'u1', email: 'u1@example.com', roles: {} };
const admin = { ...person, role: 'admin', isAdmin: true };

describe('who may see and change the limits of the whole installation', () => {
  let app: INestApplication;
  let user: object;
  let binding: object;
  const set = jest.fn(async (asked: object) => asked);

  beforeAll(async () => {
    const query: Record<string, unknown> = {
      getMany: async () => [
        { principalType: 'user', principalRef: person.email, ...binding },
      ],
    };
    query.where = () => query;
    query.orWhere = () => query;
    const module = await Test.createTestingModule({
      controllers: [StackInstanceSettingsController],
      providers: [
        { provide: APP_GUARD, useClass: PermissionsGuard },
        { provide: APP_GUARD, useClass: SectionAccessGuard },
        PolicyEngineService,
        { provide: POLICY_ENGINE, useExisting: PolicyEngineService },
        {
          provide: getRepositoryToken(IamRoleBindingEntity),
          useValue: { createQueryBuilder: () => query },
        },
        {
          provide: getRepositoryToken(IamGroupEntity),
          useValue: { find: async () => [] },
        },
        {
          provide: StackInstanceSettingsService,
          useValue: { installation: async () => ({ perStack: 3 }), set },
        },
      ],
    }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ transform: true }));
    app.use((req: { user: object }, _res: unknown, next: () => void) => {
      req.user = user;
      next();
    });
    await app.init();
  });
  afterAll(() => app.close());
  beforeEach(() => {
    accessGrantsChanged();
    set.mockClear();
  });

  const answers = async (get: number, put: number) => {
    const http = request(app.getHttpServer());
    await http.get('/stack-instance-settings').expect(get);
    await http
      .put('/stack-instance-settings')
      .send({ perInstallation: 50 })
      .expect(put);
    expect(set).toHaveBeenCalledTimes(put === 200 ? 1 : 0);
  };

  it.each(['project', 'cluster', 'app'])(
    'is not somebody who maintains one %s',
    async (scopeType) => {
      user = { ...person, role: 'user', isAdmin: false };
      binding = { role: 'maintainer', scopeType, scopeRef: 'x' };
      await answers(403, 403);
    },
  );

  it('is somebody who maintains all of it', async () => {
    user = { ...person, role: 'user', isAdmin: false };
    binding = { role: 'maintainer', scopeType: 'global', scopeRef: null };
    await answers(200, 200);
  });

  it('is told what each limit goes back to and may be set to', async () => {
    user = admin;
    const { body } = await request(app.getHttpServer()).get(
      '/stack-instance-settings',
    );
    expect(body).toMatchObject({
      perStack: 3,
      defaults: {
        perStack: 3,
        maxHours: 336,
        diskMustHold: false,
        openAddresses: false,
      },
      ranges: {
        perStack: { min: 0, max: 100 },
        maxHours: { min: 1, max: 2160 },
      },
    });
    expect(Object.keys(body.ranges).sort()).toEqual(
      Object.keys(body.defaults)
        .filter((key) => !['diskMustHold', 'openAddresses'].includes(key))
        .sort(),
    );
  });

  it('is an administrator, whose key limited to one project only looks', async () => {
    user = admin;
    await answers(200, 200);
    set.mockClear();
    user = { ...admin, projectIds: ['p1'] };
    await answers(200, 403);
  });
});
