jest.mock('@kubernetes/client-node', () => ({}));

import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import {
  ACTION_CYCLE_KEY,
  ActionCycleDecl,
} from '../action-cycle/action-cycle.decorator';
import { ActionCycleGuard } from '../action-cycle/action-cycle.guard';
import {
  AGENT_SURFACE_HEADER,
  agentSurfaceHeader,
} from '../auth/utils/actor-surface';
import { ProjectsController } from './projects.controller';
import { ProjectsService } from './projects.service';

const INSTANCE = '11111111-1111-4111-8111-111111111111';

describe('DELETE /projects/:id', () => {
  let app: INestApplication;
  const remove = jest.fn();

  beforeEach(async () => {
    remove.mockReset().mockResolvedValue([]);
    const module = await Test.createTestingModule({
      controllers: [ProjectsController],
      providers: [{ provide: ProjectsService, useValue: { remove } }],
    }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true }));
    await app.init();
  });

  afterEach(() => app.close());

  const send = (body?: object) => {
    const call = request(app.getHttpServer()).delete('/projects/p1');
    return body ? call.send(body) : call;
  };

  it('answers as before when nothing is said about instances', async () => {
    await send().expect(204);
    expect(remove).toHaveBeenCalledWith('p1', undefined);
  });

  it('says it is not deleted yet, and who it waits for', async () => {
    remove.mockResolvedValue([
      { id: INSTANCE, code: 'k3x9q2', state: 'removing' },
    ]);
    const answer = await send({ removeInstances: [INSTANCE] }).expect(202);
    expect(remove).toHaveBeenCalledWith('p1', [INSTANCE]);
    expect(answer.body).toEqual({
      deleted: false,
      waitingFor: [{ id: INSTANCE, name: 'k3x9q2', state: 'removing' }],
    });
  });

  it('refuses ids that are not ids', async () => {
    await send({ removeInstances: ['all'] }).expect(400);
    expect(remove).not.toHaveBeenCalled();
  });
});

describe('an agent that asks to delete a project', () => {
  const decl: ActionCycleDecl = Reflect.getMetadata(
    ACTION_CYCLE_KEY,
    ProjectsController.prototype.remove,
  );
  const guard = (authorize: jest.Mock) =>
    new ActionCycleGuard(
      { getAllAndOverride: () => decl } as never,
      { authorize } as never,
      { departed: jest.fn() } as never,
    );
  const ask = async (body: unknown) => {
    const authorize = jest.fn().mockResolvedValue({ proposalId: 'p1' });
    const req = {
      user: { userId: 'u1' },
      headers: { [AGENT_SURFACE_HEADER]: agentSurfaceHeader('assistant') },
      method: 'DELETE',
      path: '/api/v1/projects/p1',
      params: { id: 'p1' },
      body,
    };
    await guard(authorize).canActivate({
      getType: () => 'http',
      getHandler: () => ProjectsController.prototype.remove,
      getClass: () => ProjectsController,
      switchToHttp: () => ({ getRequest: () => req }),
    } as never);
    return authorize.mock.calls.length;
  };

  it('is stopped only when temporary instances go too', async () => {
    expect(await ask({ removeInstances: [INSTANCE] })).toBe(1);
    expect(await ask({ removeInstances: 'x' })).toBe(1);
    expect(await ask(undefined)).toBe(0);
    expect(await ask({ removeInstances: [] })).toBe(0);
  });

  it('puts the loss of their data to the person', () => {
    expect(decl.consequence).toContain('data');
    expect(decl.clause!({ removeInstances: [INSTANCE] })).toContain(
      '1 temporary instance',
    );
  });
});
