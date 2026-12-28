import { ConflictException, ForbiddenException } from '@nestjs/common';
import { ActionAttempt } from '../action-cycle.service';
import { ActionCycleDecl } from '../action-cycle.decorator';
import {
  ACTION_PROPOSAL_CODE,
  PROPOSAL_DECISION,
  ProposalDecision,
} from '../action-cycle.core';
import { buildCycle, CycleHarness } from '../testing/cycle.harness-spec';

const RESTART: ActionCycleDecl = {
  action: 'POST /applications/:appId/restart',
  bind: ['appId'],
  sentence: 'restart application {appId}',
  outcome: 'restart',
};
const SCALE: ActionCycleDecl = {
  action: 'PATCH /applications/:appId/replicas',
  bind: ['appId'],
  sentence: 'change the copies of application {appId}',
  outcome: 'replicas',
  limits: (body) => {
    const replicas = (body as { replicas?: number }).replicas;
    return replicas ? { replicas } : undefined;
  },
};
const REMOVE: ActionCycleDecl = {
  action: 'DELETE /applications/:id/install',
  bind: ['id'],
  sentence: 'remove application {id}',
  outcome: 'returned',
};
const DEPLOY: ActionCycleDecl = {
  action: 'POST /applications/:id/deploy',
  bind: ['id'],
  sentence: 'deploy application {id}',
  outcome: 'returned',
};

const PERSON = { userId: 'owner' };

const attempt = (
  decl = RESTART,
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

async function ask(cycle: CycleHarness, what = attempt()): Promise<string> {
  const said = await refusal(cycle.service.authorize(what));
  expect(said.code).toBe(ACTION_PROPOSAL_CODE);
  return said.proposalId;
}

const answer = (
  cycle: CycleHarness,
  id: string,
  decision: ProposalDecision = PROPOSAL_DECISION.ONCE,
  options = {},
) => cycle.service.decideProposal(id, PERSON, decision, options);

const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000);

describe('an approved command', () => {
  it('changes nothing until the person says yes', async () => {
    const cycle = buildCycle({ decls: [RESTART] });
    await ask(cycle);
    await cycle.executor.sweep();
    expect(cycle.ran).toHaveLength(0);
    expect(cycle.commands.rows).toHaveLength(0);
  });

  it('is written with the answer, and a later copy of the API can carry it out', async () => {
    const cycle = buildCycle({ decls: [RESTART], execute: false });
    const { command } = await answer(cycle, await ask(cycle));
    expect(command?.status).toBe('AUTHORIZED');
    expect(cycle.ran).toHaveLength(0);

    await cycle.executor.sweep();
    await cycle.executor.idle();
    expect(cycle.ran).toHaveLength(1);
    expect(cycle.commands.rows[0].status).toBe('SUCCEEDED');
  });

  it('is started once by two sweeps that meet it together', async () => {
    const cycle = buildCycle({ decls: [RESTART], execute: false });
    await answer(cycle, await ask(cycle));
    await Promise.all([cycle.executor.sweep(), cycle.executor.sweep()]);
    await cycle.executor.idle();
    expect(cycle.ran).toHaveLength(1);
  });

  it.each([
    [PROPOSAL_DECISION.ONCE, PROPOSAL_DECISION.ONCE],
    [PROPOSAL_DECISION.ONCE, PROPOSAL_DECISION.DENY],
    [PROPOSAL_DECISION.DENY, PROPOSAL_DECISION.ONCE],
    [PROPOSAL_DECISION.ALWAYS, PROPOSAL_DECISION.ONCE],
  ])('takes one answer when %s and %s arrive together', async (a, b) => {
    const cycle = buildCycle({ decls: [RESTART] });
    const id = await ask(cycle);
    const answers = await Promise.allSettled([
      answer(cycle, id, a),
      answer(cycle, id, b),
    ]);
    await cycle.executor.idle();
    expect(answers.map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
    expect((answers[1] as PromiseRejectedResult).reason).toMatchObject({
      status: 409,
      response: { code: 'ACTION_ALREADY_DECIDED' },
    });
    const runs = a === PROPOSAL_DECISION.DENY ? 0 : 1;
    expect(cycle.commands.rows).toHaveLength(runs);
    expect(cycle.ran).toHaveLength(runs);
  });

  it('does not keep the arguments after it ends, nor after a no', async () => {
    const cycle = buildCycle({ decls: [RESTART, DEPLOY] });
    await answer(cycle, await ask(cycle));
    await answer(
      cycle,
      await ask(cycle, attempt(DEPLOY)),
      PROPOSAL_DECISION.DENY,
    );
    await cycle.executor.idle();
    expect(cycle.proposals.rows.map((p) => p.argumentsSealed)).toEqual([
      null,
      null,
    ]);
  });
});

describe('what stops it before it starts', () => {
  const late = async (change: (cycle: CycleHarness) => void) => {
    const cycle = buildCycle({ decls: [RESTART, DEPLOY], execute: false });
    cycle.world.target = {
      type: 'application',
      id: 'app-1',
      projectId: 'p1',
      version: { release: 7 },
    };
    await answer(cycle, await ask(cycle));
    change(cycle);
    await cycle.executor.sweep();
    await cycle.executor.idle();
    expect(cycle.ran).toHaveLength(0);
    return cycle.commands.rows[0];
  };

  it('an approval nobody used in time', async () => {
    const command = await late((cycle) => {
      cycle.commands.rows[0].consentExpiresAt = minutesAgo(1);
    });
    expect(command).toMatchObject({
      status: 'BLOCKED',
      reason: 'consent_expired',
    });
  });

  it('a key revoked, or a person who left', async () => {
    const command = await late((cycle) => {
      cycle.world.principal = () => {
        throw new ForbiddenException('The key that asked was revoked.');
      };
    });
    expect(command).toMatchObject({
      status: 'BLOCKED',
      reason: 'requester_gone',
      message: 'The key that asked was revoked.',
    });
  });

  it.each([
    ['another release', { version: { release: 8 } }, /release was 7/],
    ['an app created again', { id: 'app-2' }, /replaced/],
    ['another project', { projectId: 'p2' }, /another project/],
  ])('%s', async (_what, change, says) => {
    const command = await late((cycle) => {
      cycle.world.target = { ...cycle.world.target!, ...change };
    });
    expect(command).toMatchObject({
      status: 'BLOCKED',
      reason: 'target_changed',
    });
    expect(command.message).toMatch(says);
  });

  it('a resource that is gone', async () => {
    const command = await late((cycle) => {
      cycle.world.target = null;
    });
    expect(command).toMatchObject({ status: 'BLOCKED', reason: 'target_gone' });
  });

  it('a route whose own checks refuse now', async () => {
    const command = await late((cycle) => {
      const catalog = cycle.executor['catalog'];
      catalog.run = () =>
        Promise.reject(new ForbiddenException('No longer your project'));
    });
    expect(command).toMatchObject({
      status: 'BLOCKED',
      reason: 'not_allowed',
      message: 'No longer your project',
    });
  });

  it('an "always" taken back before it started', async () => {
    const cycle = buildCycle({ decls: [RESTART], execute: false });
    const { concession } = await answer(
      cycle,
      await ask(cycle),
      PROPOSAL_DECISION.ALWAYS,
    );
    await cycle.service.revoke(concession!.id, 'owner');
    await cycle.executor.sweep();
    await cycle.executor.idle();
    expect(cycle.ran).toHaveLength(0);
    expect(cycle.commands.rows[0].reason).toBe('stopped');
  });

  it('a request nobody answered in time', async () => {
    const cycle = buildCycle({ decls: [RESTART] });
    const id = await ask(cycle);
    cycle.proposals.rows[0].expiresAt = minutesAgo(1);
    await expect(answer(cycle, id)).rejects.toBeInstanceOf(ForbiddenException);
    expect(cycle.commands.rows).toHaveLength(0);
  });
});

describe('an API that stops half way', () => {
  const interrupted = async (
    decl: ActionCycleDecl,
    left: (cycle: CycleHarness, commandId: string) => void,
  ) => {
    const cycle = buildCycle({ decls: [decl], execute: false });
    const { command } = await answer(cycle, await ask(cycle, attempt(decl)));
    Object.assign(cycle.commands.rows[0], {
      status: 'RUNNING',
      claimToken: 'the copy that stopped',
      leaseUntil: minutesAgo(1),
    });
    left(cycle, command!.id);
    await cycle.executor.sweep();
    await cycle.executor.idle();
    return { cycle, command: cycle.commands.rows[0] };
  };

  it('before the effect: another copy does it', async () => {
    const { cycle, command } = await interrupted(RESTART, () => undefined);
    expect(cycle.ran).toHaveLength(1);
    expect(command.status).toBe('SUCCEEDED');
  });

  it('after a restart that went through: it is found, not repeated', async () => {
    const { cycle, command } = await interrupted(RESTART, (c, id) => {
      c.commands.rows[0].dispatchedAt = minutesAgo(5);
      c.world.workload.restartedBy = id;
    });
    expect(cycle.ran).toHaveLength(0);
    expect(command).toMatchObject({
      status: 'SUCCEEDED',
      message: 'Restarted: 1 of 1 copy ready.',
    });
  });

  it('after a restart that never reached the cluster: it says so', async () => {
    const { cycle, command } = await interrupted(RESTART, (c) => {
      c.commands.rows[0].dispatchedAt = minutesAgo(5);
      c.world.workload.restartedBy = 'an older command';
    });
    expect(cycle.ran).toHaveLength(0);
    expect(command).toMatchObject({ status: 'FAILED', reason: 'interrupted' });
  });

  it('after something it cannot see: uncertain, and nothing is sent again', async () => {
    const { cycle, command } = await interrupted(DEPLOY, (c) => {
      c.commands.rows[0].dispatchedAt = minutesAgo(1);
    });
    expect(command.status).toBe('UNCERTAIN');

    await cycle.executor.sweep();
    const said = await refusal(cycle.service.authorize(attempt(DEPLOY)));
    expect(said.code).toBe('ACTION_COMMAND_UNCERTAIN');
    expect(cycle.ran).toHaveLength(0);
    expect(cycle.proposals.rows).toHaveLength(1);

    await cycle.service.settle(said.proposalId, 'owner', false);
    const told = await refusal(cycle.service.authorize(attempt(DEPLOY)));
    expect(told).toMatchObject({
      code: 'ACTION_COMMAND_FAILED',
      commandReason: 'settled_by_person',
    });
    expect(await ask(cycle, attempt(DEPLOY))).not.toBe(said.proposalId);
  });

  it('after an operation was started: it follows that operation', async () => {
    const { cycle, command } = await interrupted(DEPLOY, (c) => {
      c.commands.rows[0].dispatchedAt = minutesAgo(1);
      c.operations.rows.push({
        id: 'op-1',
        commandId: c.commands.rows[0].id,
        createdAt: new Date(),
        status: 'COMPLETED',
      });
    });
    expect(cycle.ran).toHaveLength(0);
    expect(command).toMatchObject({ status: 'SUCCEEDED', operationId: 'op-1' });
  });

  it('a copy that comes back late can no longer write', async () => {
    const cycle = buildCycle({ decls: [RESTART] });
    let release = () => {};
    cycle.route.run = () => new Promise<void>((go) => (release = go));
    await answer(cycle, await ask(cycle));
    await new Promise((go) => setTimeout(go, 5));
    Object.assign(cycle.commands.rows[0], {
      claimToken: 'another copy',
      status: 'FAILED',
      reason: 'theirs',
    });
    release();
    await cycle.executor.idle();
    expect(cycle.commands.rows[0].reason).toBe('theirs');
  });
});

describe('the outcome is what is seen, not what was answered', () => {
  it('stays under way until the new copies are ready', async () => {
    const cycle = buildCycle({ decls: [RESTART] });
    cycle.world.workload = {
      settled: true,
      desired: 2,
      ready: 2,
      updated: 1,
      outdated: 1,
    };
    await answer(cycle, await ask(cycle));
    await cycle.executor.idle();
    expect(cycle.commands.rows[0].status).toBe('OBSERVING');
    expect((await refusal(cycle.service.authorize(attempt()))).code).toBe(
      'ACTION_COMMAND_RUNNING',
    );

    Object.assign(cycle.world.workload, { updated: 2, outdated: 0 });
    cycle.commands.rows[0].leaseUntil = minutesAgo(1);
    await cycle.executor.sweep();
    await cycle.executor.idle();
    expect(cycle.commands.rows[0].status).toBe('SUCCEEDED');
    expect(cycle.ran).toHaveLength(1);
  });

  it('fails when they never are', async () => {
    const cycle = buildCycle({ decls: [RESTART] });
    cycle.world.workload.ready = 0;
    await answer(cycle, await ask(cycle));
    await cycle.executor.idle();
    Object.assign(cycle.commands.rows[0], {
      dispatchedAt: minutesAgo(16),
      leaseUntil: minutesAgo(1),
    });
    await cycle.executor.sweep();
    await cycle.executor.idle();
    expect(cycle.commands.rows[0]).toMatchObject({
      status: 'FAILED',
      reason: 'not_reached',
    });
  });

  it('is a failure when the service says no', async () => {
    const cycle = buildCycle({
      decls: [RESTART],
      route: () => {
        throw new ConflictException('It is being moved');
      },
    });
    await answer(cycle, await ask(cycle));
    await cycle.executor.idle();
    expect(cycle.commands.rows[0]).toMatchObject({
      status: 'FAILED',
      reason: 'refused',
      message: 'It is being moved',
    });
    expect(await refusal(cycle.service.authorize(attempt()))).toMatchObject({
      code: 'ACTION_COMMAND_FAILED',
      statusCode: 409,
    });
  });
});

describe('a client that names its operations', () => {
  const named = (operationKey: string, over: Partial<ActionAttempt> = {}) =>
    attempt(RESTART, { operationKey, ...over });

  it('gets one effect however often it repeats a name', async () => {
    const cycle = buildCycle({ decls: [RESTART], route: () => ({ n: 1 }) });
    await answer(cycle, await ask(cycle, named('a')));
    await cycle.executor.idle();
    for (let i = 0; i < 3; i++) {
      await expect(cycle.service.authorize(named('a'))).resolves.toMatchObject({
        replay: { value: { n: 1 } },
      });
    }
    expect(cycle.ran).toHaveLength(1);
  });

  it('can ask for the same thing twice under two names', async () => {
    const cycle = buildCycle({ decls: [RESTART] });
    const first = await ask(cycle, named('a'));
    const second = await ask(cycle, named('b'));
    expect(second).not.toBe(first);
    await answer(cycle, first);
    await answer(cycle, second);
    await cycle.executor.idle();
    expect(cycle.ran).toHaveLength(2);
  });

  it('is refused when a name comes back with other arguments', async () => {
    const cycle = buildCycle({ decls: [RESTART] });
    await ask(cycle, named('a'));
    const said = await refusal(
      cycle.service.authorize(named('a', { body: { hard: true } })),
    );
    expect(said).toMatchObject({
      code: 'OPERATION_KEY_REUSED',
      statusCode: 409,
    });
  });

  it('gets one effect under a standing permission too', async () => {
    const cycle = buildCycle({ decls: [RESTART] });
    await answer(cycle, await ask(cycle), PROPOSAL_DECISION.ALWAYS);
    await cycle.executor.idle();
    await cycle.service.authorize(named('nightly'));
    await cycle.service.authorize(named('nightly'));
    expect(cycle.ran).toHaveLength(2);
    expect(cycle.commands.rows[1].grantId).toBe(cycle.concessions.rows[0].id);
  });

  it('does not share its name with another agent of the same person', async () => {
    const cycle = buildCycle({ decls: [RESTART] });
    const mine = await ask(cycle, named('a'));
    const theirs = await ask(cycle, named('a', { keyId: 'key-2' }));
    expect(theirs).not.toBe(mine);
  });
});

describe('how far a yes goes', () => {
  const scale = (replicas: number) => attempt(SCALE, { body: { replicas } });

  it('"always" covers up to the number that was read', async () => {
    const cycle = buildCycle({ decls: [SCALE] });
    cycle.world.workload = {
      settled: true,
      desired: 3,
      ready: 3,
      updated: 3,
      outdated: 0,
    };
    await answer(cycle, await ask(cycle, scale(3)), PROPOSAL_DECISION.ALWAYS);
    await cycle.executor.idle();
    await expect(cycle.service.authorize(scale(2))).resolves.toMatchObject({
      grantId: cycle.concessions.rows[0].id,
    });
    await ask(cycle, scale(4));
  });

  it('"always" is refused when the request states no bound', async () => {
    const cycle = buildCycle({ decls: [SCALE] });
    const id = await ask(cycle, scale(0));
    await expect(
      answer(cycle, id, PROPOSAL_DECISION.ALWAYS),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(cycle.proposals.rows[0].status).toBe('PENDING');
    expect(cycle.concessions.rows).toHaveLength(0);
  });

  it('"always" ends by itself when the person set an end', async () => {
    const cycle = buildCycle({ decls: [RESTART] });
    await answer(cycle, await ask(cycle), PROPOSAL_DECISION.ALWAYS, {
      expiresInDays: 7,
    });
    await cycle.executor.idle();
    await cycle.service.collected(cycle.commands.rows[0].id);
    await cycle.service.authorize(attempt());
    cycle.concessions.rows[0].expiresAt = minutesAgo(1);
    await ask(cycle);
  });

  it('removing something takes its name', async () => {
    const cycle = buildCycle({ decls: [REMOVE] });
    cycle.world.target = { type: 'application', id: 'app-1', name: 'shop' };
    const id = await ask(cycle, attempt(REMOVE));
    expect(await refusal(answer(cycle, id))).toMatchObject({
      code: 'ACTION_NAME_REQUIRED',
    });
    expect(cycle.proposals.rows[0].status).toBe('PENDING');
    await answer(cycle, id, PROPOSAL_DECISION.ONCE, { confirmName: 'shop' });
    await cycle.executor.idle();
    expect(cycle.ran).toHaveLength(1);
  });

  it('a no stands for a day, then the same call may ask again', async () => {
    const cycle = buildCycle({ decls: [RESTART] });
    await answer(cycle, await ask(cycle), PROPOSAL_DECISION.DENY);
    expect((await refusal(cycle.service.authorize(attempt()))).code).toBe(
      'ACTION_PROPOSAL_DENIED',
    );
    cycle.proposals.rows[0].decidedAt = minutesAgo(25 * 60);
    await ask(cycle);
  });

  it('arguments the route would refuse never reach the person', async () => {
    const cycle = buildCycle({ decls: [SCALE] });
    cycle.route.check = () => {
      throw new ConflictException('replicas must be a number');
    };
    await expect(cycle.service.authorize(scale(1))).rejects.toThrow(
      'replicas must be a number',
    );
    expect(cycle.proposals.rows).toHaveLength(0);
  });
});
