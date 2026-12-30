import { ForbiddenException } from '@nestjs/common';
import { ActionSubjectNames } from './action-subject-names';
import { buildCycle } from './testing/cycle.harness-spec';
import { CommandTargetService } from './commands/command-target.service';
import { instanceDataClause } from '../stacks/dto/stack-real-data.dto';
import { asksForInstances } from '../stacks/dto/confirmed-instances.dto';
import { ActionCycleDecl } from './action-cycle.decorator';
import { GOES_TO } from './copy-target.core';
import {
  ALWAYS_ASK_ACTIONS,
  PROPOSAL_DECISION,
  PROPOSAL_STATUS,
  argsDigest,
} from './action-cycle.core';

const REMOVE: ActionCycleDecl = {
  action: 'DELETE /applications/:id/install',
  bind: ['id'],
  sentence: 'remove application {id} for good',
  outcome: { watch: 'operations' },
};

function service(opts: {
  concessions?: Record<string, unknown>[];
  proposal?: Record<string, unknown>;
  databases?: string[];
  realData?: boolean;
  names?: ActionSubjectNames;
  query?: (sql: string) => Promise<unknown[]>;
}) {
  const world = {
    databases: opts.databases ?? [],
    realData: opts.realData ?? false,
  };
  const names = {
    label: (_action: string, binding?: Record<string, string>) =>
      Promise.resolve(binding ? { ...binding, id: 'flui-managed' } : binding),
    covered: async () => [
      ...world.databases,
      ...(world.realData ? ['real data'] : []),
    ],
    dependsOnWhatIsThere: () => true,
    holdsRealData: async () => world.realData,
    asksAPerson: async () => false,
    told: async (_action: string, _binding: unknown, body: unknown) => body,
    assertDataSaid: async (): Promise<void> => undefined,
  };
  const subjectNames = opts.names ?? names;
  const db = { query: opts.query ?? (async () => [{ id: A1, name: 'shop' }]) };
  const cycle = buildCycle({
    subjectNames,
    targets: new CommandTargetService(db as never, subjectNames as never),
  });
  cycle.concessions.rows.push(...(opts.concessions ?? []));
  if (opts.proposal) cycle.proposals.rows.push(opts.proposal);
  return {
    ...cycle,
    svc: cycle.service,
    saved: cycle.proposals.rows,
    names,
    now: world,
  };
}

const A1 = '0b0c0d0e-0000-4000-8000-0000000000a1';

const attempt = {
  decl: REMOVE,
  ownerUserId: 'u1',
  keyId: 'k1',
  method: 'DELETE',
  path: `/applications/${A1}/install`,
  params: { id: A1 },
};

describe('an action a person answers every time', () => {
  it('lists the removal tools and the routes that widen a key', () => {
    expect(ALWAYS_ASK_ACTIONS.has('DELETE /applications/:id/install')).toBe(
      true,
    );
    expect(ALWAYS_ASK_ACTIONS.has('DELETE /applications/:id')).toBe(true);
    expect(ALWAYS_ASK_ACTIONS.has('DELETE /catalog/installs/:id')).toBe(true);
    expect(ALWAYS_ASK_ACTIONS.has('PATCH /auth/api-keys/:id/scopes')).toBe(
      true,
    );
    expect(ALWAYS_ASK_ACTIONS.has('POST /applications/:id/deploy')).toBe(false);
  });

  it('asks again even where an "always" was granted before', async () => {
    const standing = {
      id: 'c1',
      keyId: 'k1',
      ownerUserId: 'u1',
      action: REMOVE.action,
      binding: { id: A1 },
      revokedAt: null,
    };
    const { svc, saved, concessions } = service({ concessions: [standing] });
    const looked = jest.spyOn(concessions, 'find');

    await expect(svc.authorize(attempt)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(looked).not.toHaveBeenCalled();
    expect(saved[0]?.offersAlways).toBe(false);
    expect(saved[0]?.sentence).toBe('remove application flui-managed for good');
    expect(saved[0]?.binding).toEqual({ id: A1 });
  });

  it('puts in its sentence what Flui knows of the backups the request names', async () => {
    const { svc, saved, names } = service({});
    names.told = async () => ({ of: '2026-12-20' });
    const decl = { ...REMOVE, clause: (body: any) => `backup of ${body.of}` };
    await expect(
      svc.authorize({ ...attempt, decl, body: { of: '2030-01-01' } }),
    ).rejects.toThrow('backup of 2026-12-20');
    expect(saved[0].sentence).toContain('backup of 2026-12-20');
  });

  it('says where a copy goes in the sentence and in what follows from it', async () => {
    const { svc, saved, names } = service({});
    names.told = async () => ({
      [GOES_TO]: { cluster: 'milan', project: 'Shop', isAway: true },
    });
    const decl = {
      ...REMOVE,
      clause: instanceDataClause,
      consequence: 'It is copied.',
    };
    await expect(svc.authorize({ ...attempt, decl })).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    const where =
      'project "Shop", on cluster "milan", not the one of the original';
    expect(saved[0].sentence).toContain(`— in ${where}, copying`);
    expect(saved[0].consequence).toBe(`It is copied. It goes to ${where}.`);
  });

  it('asks nobody for what would be refused anyway', async () => {
    const { svc, saved, names } = service({});
    names.assertDataSaid = () => Promise.reject(new Error('not said'));
    await expect(svc.authorize(attempt)).rejects.toThrow('not said');
    expect(saved).toEqual([]);
  });

  it('spends no yes on a copy of other data, from elsewhere or to elsewhere', async () => {
    const digest = async (more: object) => {
      const { svc, saved } = service({});
      const body = {
        confirm: 'Shop',
        databases: [{ component: 'db', use: 'copy', from: 'live' }],
        ...more,
      };
      await svc.authorize({ ...attempt, body }).catch(() => undefined);
      return saved[0].argsDigest;
    };
    const db = { component: 'db', use: 'copy', from: 'backup' };
    const all = await Promise.all(
      [
        {},
        { databases: [db] },
        { databases: [{ ...db, fresh: true }] },
        { databases: [{ ...db, artifactId: 'a' }] },
        { databases: [{ ...db, artifactId: 'a', at: '2026-12-20T10:00:00Z' }] },
        { uncheckedBackups: true },
        { withoutAnonymization: true },
        { clusterId: 'c2' },
        { stopOriginal: 5 },
        { stopOriginal: 6 },
        { dataKeys: [{ component: 'api', name: 'K', use: 'original' }] },
        { dataKeys: [{ component: 'api', name: 'K', use: 'reencrypt' }] },
      ].map(digest),
    );
    expect(new Set(all).size).toBe(all.length);
  });

  describe('when what would go is not what it was', () => {
    const yes = { userId: 'u1' };

    it('closes the request that says less, and asks again', async () => {
      const { svc, saved, now, events } = service({ databases: ['a'] });
      const told: string[] = [];
      events.on(({ what, proposal }) => {
        told.push(`${what} ${proposal.status}`);
      });
      await svc.authorize(attempt).catch(() => undefined);
      await svc.authorize(attempt).catch(() => undefined);
      expect(saved).toHaveLength(1);

      now.databases = ['a', 'b'];
      await expect(svc.authorize(attempt)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(saved.map((p) => p.status)).toEqual(['EXPIRED', 'PENDING']);
      expect(saved[0].argumentsSealed).toBeNull();
      expect(told).toEqual([
        'raised PENDING',
        'decided EXPIRED',
        'raised PENDING',
      ]);
      await expect(
        svc.decideProposal(saved[0].id, yes, PROPOSAL_DECISION.ONCE),
      ).rejects.toThrow('has expired');
    });

    it('keeps the name a client gave the operation', async () => {
      const { svc, saved, now } = service({ databases: ['a'] });
      const named = { ...attempt, operationKey: 'op-1' };
      await svc.authorize(named).catch(() => undefined);
      now.databases = [];
      await svc.authorize(named).catch(() => undefined);
      expect(saved.map((p) => [p.status, p.operationKey])).toEqual([
        ['EXPIRED', null],
        ['PENDING', 'op-1'],
      ]);
    });

    it('answers with the yes that came first, and asks nothing new', async () => {
      const { svc, saved, now, proposals } = service({ databases: ['a'] });
      await svc.authorize(attempt).catch(() => undefined);
      now.databases = ['a', 'b'];
      const update = proposals.update.bind(proposals);
      jest.spyOn(proposals, 'update').mockImplementation((where, patch) => {
        saved[0].status = 'APPROVED';
        return update(where, patch);
      });
      await expect(svc.authorize(attempt)).rejects.toMatchObject({
        response: { proposalId: saved[0].id },
      });
      expect(saved).toHaveLength(1);
      expect(saved[0].status).toBe('APPROVED');
    });

    it.each([
      ['more', ['a'], ['a', 'b']],
      ['less', ['a', 'b'], ['a']],
      ['another', ['a'], ['b']],
    ])('stops a yes when %s would go', async (_which, asked, then) => {
      const { svc, saved, now, commands, executor, ran } = service({
        databases: asked,
      });
      await svc.authorize(attempt).catch(() => undefined);
      now.databases = then;
      await svc.decideProposal(saved[0].id, yes, PROPOSAL_DECISION.ONCE, {
        confirmName: 'shop',
      });
      await executor.idle();
      expect(ran).toEqual([]);
      expect(commands.rows[0]).toMatchObject({
        status: 'BLOCKED',
        reason: 'target_changed',
      });
    });

    it('carries out a yes to what is still the same', async () => {
      const { svc, saved, executor, ran } = service({ databases: ['a', 'b'] });
      await svc.authorize(attempt).catch(() => undefined);
      await svc.decideProposal(saved[0].id, yes, PROPOSAL_DECISION.ONCE, {
        confirmName: 'shop',
      });
      await executor.idle();
      expect(ran).toHaveLength(1);
    });
  });

  it('raises no request when what would go could not be read', async () => {
    const { svc, saved, names } = service({});
    names.covered = () => Promise.reject(new Error('not readable'));
    await expect(svc.authorize(attempt)).rejects.toMatchObject({ status: 503 });
    expect(saved).toEqual([]);
  });

  it('refuses "always" on a request raised before the action joined the list', async () => {
    const { svc } = service({
      proposal: {
        id: 'p1',
        ownerUserId: 'u1',
        action: REMOVE.action,
        status: PROPOSAL_STATUS.PENDING,
        offersAlways: true,
        expiresAt: new Date(Date.now() + 60_000),
      },
    });

    await expect(
      svc.decideProposal('p1', { userId: 'u1' }, PROPOSAL_DECISION.ALWAYS),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('asks an expired question again in today’s words, under the same id', async () => {
    const { svc, saved } = service({
      proposal: {
        id: 'p-old',
        ownerUserId: 'u1',
        keyId: 'k1',
        argsDigest: argsDigest(REMOVE.action, { id: A1 }, undefined, undefined),
        action: REMOVE.action,
        status: PROPOSAL_STATUS.PENDING,
        sentence: 'remove application a1 for good',
        offersAlways: true,
        expiresAt: new Date(Date.now() - 60_000),
      },
    });

    const decl = { ...REMOVE, consequence: 'Its data goes.' };
    await expect(svc.authorize({ ...attempt, decl })).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(saved[0]?.id).toBe('p-old');
    expect(saved[0]?.sentence).toBe('remove application flui-managed for good');
    expect(saved[0]?.offersAlways).toBe(false);
    expect(saved[0]?.consequence).toBe('Its data goes.');
  });
});

describe('going on with a permanent copy that holds data of the original', () => {
  const params = { projectId: 'p', stackId: A1 };
  const RETRY: ActionCycleDecl = {
    action: 'POST /projects/:projectId/stacks/:stackId/cloning/retry',
    bind: ['projectId', 'stackId'],
    sentence: 'go on making stack {stackId}',
    consequence: 'What stopped is started again.',
    outcome: { watch: 'copy-made' },
  };
  const retry = {
    ...attempt,
    decl: RETRY,
    method: 'POST',
    path: '/projects/p/stacks/s/cloning/retry',
    params,
  };
  const standing = {
    id: 'c1',
    keyId: 'k1',
    ownerUserId: 'u1',
    action: RETRY.action,
    binding: params,
    revokedAt: null,
  };

  it('is asked every time, and offers no "always"', async () => {
    const { svc, saved } = service({ concessions: [standing], realData: true });
    await expect(svc.authorize(retry)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(saved[0]).toMatchObject({
      offersAlways: false,
      consequence: 'What stopped is started again.',
    });
  });

  it('does not run under an "always" once it holds some', async () => {
    const { svc, saved, now, executor, ran, commands } = service({});
    await svc.authorize(retry).catch(() => undefined);
    expect(saved[0].offersAlways).toBe(true);
    now.realData = true;
    await svc.decideProposal(
      saved[0].id,
      { userId: 'u1' },
      PROPOSAL_DECISION.ALWAYS,
    );
    await executor.idle();
    expect(ran).toEqual([]);
    expect(commands.rows[0]).toMatchObject({ status: 'BLOCKED' });
    await expect(svc.authorize(retry)).rejects.toMatchObject({ status: 409 });
    await expect(svc.authorize(retry)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(saved).toHaveLength(2);
    expect(saved[1].offersAlways).toBe(false);
  });

  it.each([[undefined], ['op-1']])(
    'is asked when it takes some in while the "always" is looked up (key %s)',
    async (operationKey) => {
      const { svc, saved, names, now, ran, commands, concessions } = service({
        concessions: [{ ...standing }],
      });
      names.holdsRealData = async () => {
        const before = now.realData;
        now.realData = true;
        return before;
      };
      await expect(
        svc.authorize({ ...retry, operationKey }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(ran).toEqual([]);
      expect(commands.rows).toEqual([]);
      expect(saved).toHaveLength(1);
      expect(saved[0]).toMatchObject({
        status: PROPOSAL_STATUS.PENDING,
        offersAlways: false,
      });
      expect(concessions.rows[0].lastUsedAt).toBeUndefined();
    },
  );

  it('is covered by an "always" for one without', async () => {
    const { svc } = service({ concessions: [standing] });
    await expect(svc.authorize(retry)).resolves.toEqual({ grantId: 'c1' });
  });
});

describe('a new version for an instance whose new backup was taken meanwhile', () => {
  const ID = '0b0c0d0e-0000-4000-8000-000000000001';
  const UPDATE: ActionCycleDecl = {
    action: 'PATCH /projects/:projectId/stack-instances/:instanceId',
    bind: ['projectId', 'instanceId'],
    sentence: 'change the versions or the end of {instanceId}',
    outcome: { watch: 'instance-ready' },
  };
  const params = { projectId: ID, instanceId: ID };
  const standing = {
    id: 'c1',
    keyId: 'k1',
    ownerUserId: 'u1',
    action: UPDATE.action,
    binding: params,
    revokedAt: null as Date | null,
  };
  const query = async (sql: string) => {
    if (sql.includes('"backup_jobs"')) {
      return [{ jobId: ID, id: ID, takenAt: '2026-12-20T10:00:00Z' }];
    }
    if (!sql.includes('AS fresh')) return [{ name: 'Shop (a1b2)' }];
    return [
      {
        asked: { at: '2026-12-20T09:00:00.000Z', generation: 2 },
        renewed: 1,
        real: null,
        fresh: { generation: 2, of: { db: { jobId: ID } } },
      },
    ];
  };
  const patched = (body: unknown) => {
    const names = new ActionSubjectNames({ query } as never);
    const { svc, saved } = service({ concessions: [standing], names, query });
    const path = `/projects/${ID}/stack-instances/${ID}`;
    const method = 'PATCH';
    const asked = { ...attempt, decl: UPDATE, method, path, params, body };
    return { answer: svc.authorize(asked), saved };
  };

  it('is asked every time, and says of when it is', async () => {
    const versions = [{ component: 'api', from: 'commit', ref: 'abc1234' }];
    const { answer, saved } = patched({ versions });
    await expect(answer).rejects.toBeInstanceOf(ForbiddenException);
    expect(saved[0]).toMatchObject({ offersAlways: false });
    expect(saved[0].sentence).toContain(
      'the data of "db" from the backup that was taken for it on 2026-12-20 10:00:00 UTC',
    );
  });

  it('leaves another end to the "always" there is', async () => {
    const { answer } = patched({ expiresAt: '2026-12-30T00:00:00Z' });
    await expect(answer).resolves.toEqual({ grantId: 'c1' });
  });
});

describe('a body a person answers every time', () => {
  const DISSOLVE: ActionCycleDecl = {
    action: 'DELETE /projects/:projectId/stacks/:stackId',
    bind: ['projectId', 'stackId'],
    sentence: 'dissolve stack {stackId}',
    consequence: 'The group goes.',
    outcome: { watch: 'instances-gone' },
    everyTime: { asks: asksForInstances, consequence: 'The data is lost.' },
  };
  const params = { projectId: 'p', stackId: A1 };
  const dissolve = (body?: unknown) => ({
    ...attempt,
    decl: DISSOLVE,
    path: '/projects/p/stacks/s',
    params,
    body,
  });
  const standing = {
    id: 'c1',
    keyId: 'k1',
    ownerUserId: 'u1',
    action: DISSOLVE.action,
    binding: params,
    revokedAt: null,
  };

  it.each([[undefined], [{}], [{ removeInstances: [] }]])(
    'leaves an "always" as it was for %j',
    async (body) => {
      const { svc } = service({ concessions: [standing] });
      await expect(svc.authorize(dissolve(body))).resolves.toEqual({
        grantId: 'c1',
      });
      const asked = service({});
      await asked.svc.authorize(dissolve(body)).catch(() => undefined);
      expect(asked.saved[0]).toMatchObject({
        offersAlways: true,
        consequence: 'The group goes.',
      });
    },
  );

  it.each([
    [{ removeInstances: ['i1'] }],
    [{ removeInstances: 'i1' }],
    [{ removeInstances: { 0: 'i1' } }],
  ])('covers %j with no "always", and offers none', async (body) => {
    const { svc, saved } = service({ concessions: [standing] });
    await expect(svc.authorize(dissolve(body))).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(saved[0]).toMatchObject({
      offersAlways: false,
      consequence: 'The data is lost.',
    });
  });

  it('asks when the body cannot be read', async () => {
    const { svc } = service({ concessions: [standing] });
    const decl = {
      ...DISSOLVE,
      everyTime: {
        consequence: '',
        asks: () => {
          throw new Error('unreadable');
        },
      },
    };
    await expect(svc.authorize({ ...dissolve(), decl })).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });
});
