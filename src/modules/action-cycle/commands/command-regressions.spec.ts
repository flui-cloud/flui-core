import {
  ConflictException,
  HttpException,
  InternalServerErrorException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ActionAttempt } from '../action-cycle.service';
import { ActionCycleDecl } from '../action-cycle.decorator';
import {
  ALWAYS_ASK_ACTIONS,
  DESTRUCTIVE_ACTIONS,
  PROPOSAL_DECISION,
  ProposalDecision,
  asksEveryTime,
} from '../action-cycle.core';
import { autoscalingLimits } from '../../applications/utils/action-clauses';
import { withinLimits } from '../action-cycle.core';
import { buildCycle, CycleHarness } from '../testing/cycle.harness-spec';

const DEPLOY: ActionCycleDecl = {
  action: 'POST /applications/:id/deploy',
  bind: ['id'],
  sentence: 'deploy application {id}',
  outcome: 'returned',
};
const AUTOSCALE: ActionCycleDecl = {
  action: 'PUT /applications/:id/scaling-range',
  bind: ['id'],
  sentence: 'change the range of application {id}',
  outcome: 'returned',
  limits: autoscalingLimits,
};
const RESTART: ActionCycleDecl = {
  action: 'POST /applications/:appId/restart',
  bind: ['appId'],
  sentence: 'restart application {appId}',
  outcome: 'restart',
};

const attempt = (
  decl = DEPLOY,
  over: Partial<ActionAttempt> = {},
): ActionAttempt => {
  const [method, pattern] = decl.action.split(' ');
  const param = decl.bind?.[0] ?? 'id';
  return {
    decl,
    ownerUserId: 'owner',
    keyId: 'key-1',
    method,
    path: pattern.replace(`:${param}`, 'app-1'),
    params: { [param]: 'app-1' },
    ...over,
  };
};

type Refusal = Record<string, any> & { code: string; proposalId: string };

async function refusal(work: Promise<unknown>): Promise<Refusal> {
  try {
    await work;
  } catch (error) {
    return (error as { response: Refusal }).response;
  }
  throw new Error('expected a refusal');
}

const ask = async (cycle: CycleHarness, what = attempt()): Promise<string> => {
  const said = await refusal(cycle.service.authorize(what));
  expect(said.code).toBe('ACTION_PROPOSAL_PENDING');
  return said.proposalId;
};

async function allow(
  cycle: CycleHarness,
  id: string,
  decision: ProposalDecision = PROPOSAL_DECISION.ONCE,
) {
  await cycle.service.decideProposal(id, { userId: 'owner' }, decision);
  await cycle.executor.idle();
}

const failing = (error: unknown) => () => {
  throw error;
};

describe('an answer given a second time', () => {
  it('says when it was carried out and for which request', async () => {
    const cycle = buildCycle({ decls: [DEPLOY], route: () => ({ n: 1 }) });
    const id = await ask(cycle);
    await allow(cycle, id);
    await expect(cycle.service.authorize(attempt())).resolves.toMatchObject({
      replay: { value: { n: 1 }, proposalId: id, at: expect.any(Date) },
    });
  });

  it('is not given once the agent has read how the request ended', async () => {
    const cycle = buildCycle({ decls: [DEPLOY] });
    const id = await ask(cycle);
    await allow(cycle, id);
    const [command] = await cycle.service.commandsFor([id]);
    await cycle.service.readByRequester(command);
    expect(await ask(cycle)).not.toBe(id);
    expect(cycle.ran).toHaveLength(1);
  });

  it('is still there when the first answer never arrived', async () => {
    const cycle = buildCycle({ decls: [DEPLOY] });
    await allow(cycle, await ask(cycle));
    await cycle.service.authorize(attempt());
    await expect(cycle.service.authorize(attempt())).resolves.toHaveProperty(
      'replay',
    );
    await cycle.service.collected(cycle.commands.rows[0].id);
    await ask(cycle);
  });

  it('does not reach a call without a name from one that had one', async () => {
    const cycle = buildCycle({ decls: [DEPLOY] });
    const named = await ask(cycle, attempt(DEPLOY, { operationKey: 'a' }));
    await allow(cycle, named);
    expect(await ask(cycle)).not.toBe(named);
  });
});

describe('an outcome nobody can tell', () => {
  const inDoubt = async (over: Partial<ActionAttempt> = {}) => {
    const cycle = buildCycle({
      decls: [DEPLOY],
      route: failing(new InternalServerErrorException('disk full')),
    });
    await allow(cycle, await ask(cycle, attempt(DEPLOY, over)));
    expect(cycle.commands.rows[0].status).toBe('UNCERTAIN');
    return cycle;
  };

  it('keeps the error that caused it', async () => {
    const cycle = await inDoubt();
    expect(cycle.commands.rows[0].message).toContain('disk full');
  });

  it.each([
    ['another name', { operationKey: 'b' }],
    ['no name', {}],
  ])('stops the same call under %s', async (_label, over) => {
    const cycle = await inDoubt({ operationKey: 'a' });
    const said = await refusal(cycle.service.authorize(attempt(DEPLOY, over)));
    expect(said).toMatchObject({
      code: 'ACTION_COMMAND_UNCERTAIN',
      statusCode: 409,
    });
  });

  it('stops it under a standing permission as well', async () => {
    const cycle = buildCycle({ decls: [DEPLOY] });
    await allow(cycle, await ask(cycle), PROPOSAL_DECISION.ALWAYS);
    await cycle.service.collected(cycle.commands.rows[0].id);
    await expect(cycle.service.authorize(attempt())).resolves.toEqual({
      grantId: cycle.concessions.rows[0].id,
    });
    cycle.commands.rows[0].status = 'UNCERTAIN';
    expect((await refusal(cycle.service.authorize(attempt()))).code).toBe(
      'ACTION_COMMAND_UNCERTAIN',
    );
  });

  it('is settled by a person even while a check holds it', async () => {
    const cycle = await inDoubt();
    cycle.commands.rows[0].claimToken = 'a-check';
    await cycle.service.settle(cycle.proposals.rows[0].id, 'owner', false);
    expect(cycle.commands.rows[0]).toMatchObject({
      status: 'FAILED',
      claimToken: null,
    });
  });
});

describe('an error after the call left', () => {
  it('that says nothing was changed is a failure, not a doubt', async () => {
    const cycle = buildCycle({
      decls: [DEPLOY],
      route: failing(
        new ServiceUnavailableException({
          effect: 'none',
          message: 'Could not start, so nothing was changed',
        }),
      ),
    });
    await allow(cycle, await ask(cycle));
    expect(cycle.commands.rows[0]).toMatchObject({
      status: 'FAILED',
      reason: 'refused',
    });
  });

  it('that left something behind says so', async () => {
    const cycle = buildCycle({
      decls: [DEPLOY],
      route: failing(
        new HttpException(
          { effect: 'partly', message: 'Two applications stay' },
          422,
        ),
      ),
    });
    await allow(cycle, await ask(cycle));
    expect(cycle.commands.rows[0]).toMatchObject({
      status: 'FAILED',
      reason: 'partly_done',
    });
    expect(
      (await refusal(cycle.service.authorize(attempt()))).message,
    ).toContain('only carried out in part');
  });

  it('does not hide an operation it had already started', async () => {
    const cycle = buildCycle({
      decls: [DEPLOY],
      route: (_args, command) => {
        cycle.operations.rows.push({
          id: 'op-1',
          commandId: command.commandId,
          status: 'IN_PROGRESS',
        });
        throw new ConflictException('busy');
      },
    });
    await allow(cycle, await ask(cycle));
    expect(cycle.commands.rows[0]).toMatchObject({
      status: 'OBSERVING',
      operationId: 'op-1',
    });
  });
});

describe('a copy of the API that stops', () => {
  const interrupted = async (secondsAgo: number) => {
    const cycle = buildCycle({ decls: [RESTART], execute: false });
    await allow(cycle, await ask(cycle, attempt(RESTART)));
    cycle.world.workload = {
      settled: true,
      desired: 1,
      ready: 1,
      updated: 1,
      outdated: 0,
    };
    Object.assign(cycle.commands.rows[0], {
      status: 'RUNNING',
      dispatchedAt: new Date(Date.now() - secondsAgo * 1000),
      leaseUntil: new Date(Date.now() - 1000),
      claimToken: 'the-other-copy',
    });
    await cycle.executor.sweep();
    await cycle.executor.idle();
    return cycle;
  };

  it('is given time before "nothing changed" is believed', async () => {
    const cycle = await interrupted(70);
    expect(cycle.commands.rows[0].status).toBe('RUNNING');
    expect(cycle.commands.rows[0].leaseUntil.getTime()).toBeGreaterThan(
      Date.now(),
    );
  });

  it('and is believed after it', async () => {
    const cycle = await interrupted(600);
    expect(cycle.commands.rows[0].status).toBe('FAILED');
  });

  it('starts nothing new', async () => {
    const cycle = buildCycle({ decls: [DEPLOY] });
    await cycle.executor.beforeApplicationShutdown();
    await allow(cycle, await ask(cycle));
    expect(cycle.ran).toHaveLength(0);
    expect(cycle.commands.rows[0].status).toBe('AUTHORIZED');
  });
});

describe('a request that lapsed', () => {
  it('is not reopened over an answer given in the meantime', async () => {
    const cycle = buildCycle({ decls: [DEPLOY] });
    const id = await ask(cycle);
    const [row] = cycle.proposals.rows;
    row.expiresAt = new Date(Date.now() - 1000);
    const update = cycle.proposals.update.bind(cycle.proposals);
    cycle.proposals.update = (criteria, patch) => {
      row.status = 'DENIED';
      return update(criteria, patch);
    };
    await refusal(cycle.service.authorize(attempt()));
    expect(cycle.proposals.rows.find((r) => r.id === id)?.status).toBe(
      'DENIED',
    );
  });

  it('comes back under the same id, open again', async () => {
    const cycle = buildCycle({ decls: [DEPLOY] });
    const id = await ask(cycle);
    cycle.proposals.rows[0].expiresAt = new Date(Date.now() - 1000);
    expect(await ask(cycle)).toBe(id);
    expect(cycle.proposals.rows[0].expiresAt.getTime()).toBeGreaterThan(
      Date.now(),
    );
  });
});

it('tells a client that names its calls how to ask again after a failure', async () => {
  const cycle = buildCycle({
    decls: [DEPLOY],
    route: failing(new ConflictException('busy')),
  });
  const named = attempt(DEPLOY, { operationKey: 'a' });
  await allow(cycle, await ask(cycle, named));
  expect((await refusal(cycle.service.authorize(named))).message).toContain(
    'use a new key',
  );
});

it('holds only a few calls of one credential open at once', async () => {
  const cycle = buildCycle({ decls: [DEPLOY], execute: false });
  await allow(cycle, await ask(cycle));
  cycle.service.repeatWaitMs = 1_200;
  const started = Date.now();
  const spent = await Promise.all(
    [1, 2, 3, 4, 5].map(async () => {
      await refusal(cycle.service.authorize(attempt()));
      return Date.now() - started;
    }),
  );
  expect(spent.filter((ms) => ms < 400)).toHaveLength(2);
  expect(spent.filter((ms) => ms > 900)).toHaveLength(3);
});

describe('how far a standing permission goes', () => {
  it('never covers what removes something', () => {
    for (const action of [...DESTRUCTIVE_ACTIONS, ...ALWAYS_ASK_ACTIONS]) {
      expect(asksEveryTime(action)).toBe(true);
    }
  });

  it('is not offered when the call states no edge', async () => {
    const cycle = buildCycle({ decls: [AUTOSCALE] });
    const offered = async (body: unknown) =>
      (await refusal(cycle.service.authorize(attempt(AUTOSCALE, { body }))))
        .offersAlways;
    expect(await offered({ enabled: true, min: 1, max: 4 })).toBe(true);
    expect(await offered({ enabled: true })).toBe(false);
    expect(await offered({ enabled: false, min: 1, max: 4 })).toBe(false);
  });

  describe('once given', () => {
    const HERE = {
      type: 'application',
      id: 'app-1',
      clusterId: 'cluster-1',
      projectId: 'project-1',
    };
    const given = async () => {
      const cycle = buildCycle({ decls: [RESTART, DEPLOY] });
      cycle.world.target = { ...HERE };
      const id = await ask(cycle, attempt(RESTART));
      await allow(cycle, id, PROPOSAL_DECISION.ALWAYS);
      await cycle.service.collected(cycle.commands.rows[0].id);
      return cycle;
    };

    it('holds for the same agent, action and resource, and writes down each use', async () => {
      const cycle = await given();
      const use = attempt(RESTART, { operationKey: 'operator-run:1' });
      await cycle.service.authorize(use);
      expect(cycle.ran).toHaveLength(2);
      expect(cycle.proposals.rows[1]).toMatchObject({
        operationKey: 'operator-run:1',
        concessionId: cycle.concessions.rows[0].id,
      });
      expect(cycle.concessions.rows[0].lastUsedAt).toBeInstanceOf(Date);
    });

    it.each([
      ['another agent of the same person', { keyId: 'key-2' }],
      ['another person', { ownerUserId: 'somebody' }],
      [
        'another application',
        { path: '/applications/app-2/restart', params: { appId: 'app-2' } },
      ],
    ])('is not for %s', async (_, over) => {
      const cycle = await given();
      await ask(cycle, attempt(RESTART, over));
      expect(cycle.ran).toHaveLength(1);
    });

    it('is not for another action', async () => {
      await ask(await given(), attempt(DEPLOY));
    });

    it.each([
      ['another project', { projectId: 'project-2' }],
      ['another cluster', { clusterId: 'cluster-2' }],
    ])('ends when the application moves to %s', async (_, over) => {
      const cycle = await given();
      cycle.world.target = { ...HERE, ...over };
      await ask(cycle, attempt(RESTART));
      expect(cycle.ran).toHaveLength(1);
    });

    it('ends when it is taken back', async () => {
      const cycle = await given();
      cycle.concessions.rows[0].revokedAt = new Date();
      await ask(cycle, attempt(RESTART));
    });
  });

  it('bounds the copies at rest as well as the most there can be', () => {
    const agreed = autoscalingLimits({ enabled: true, min: 1, max: 5 });
    const asked = (body: unknown) =>
      withinLimits(agreed, autoscalingLimits(body));
    expect(asked({ enabled: true, min: 1, max: 4 })).toBe(true);
    expect(asked({ enabled: true, min: 5, max: 5 })).toBe(false);
    expect(asked({ enabled: false, min: 1, max: 4 })).toBe(false);
  });
});
