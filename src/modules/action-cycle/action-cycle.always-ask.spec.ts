import { ForbiddenException } from '@nestjs/common';
import { ActionCycleService } from './action-cycle.service';
import { ActionSubjectNames } from './action-subject-names';
import { instanceDataClause } from '../stacks/dto/stack-real-data.dto';
import { asksForInstances } from '../stacks/dto/confirmed-instances.dto';
import { ActionCycleDecl } from './action-cycle.decorator';
import { GOES_TO } from './copy-target.core';
import {
  ALWAYS_ASK_ACTIONS,
  PROPOSAL_DECISION,
  PROPOSAL_STATUS,
} from './action-cycle.core';

const REMOVE: ActionCycleDecl = {
  action: 'DELETE /applications/:id/install',
  bind: ['id'],
  sentence: 'remove application {id} for good',
};

function service(opts: {
  concessions?: unknown[];
  proposal?: Record<string, unknown> | null;
  databases?: string[];
  realData?: boolean;
  names?: ActionSubjectNames;
}) {
  const saved: Record<string, unknown>[] = [];
  const proposals = {
    findOne: jest.fn().mockResolvedValue(opts.proposal ?? null),
    create: (p: Record<string, unknown>) => ({ ...p }),
    save: jest.fn((p: Record<string, unknown>) => {
      const row = { id: 'p1', ...p };
      saved.push(row);
      return Promise.resolve(row);
    }),
    update: jest.fn().mockResolvedValue({ affected: 0 }),
  };
  const concessions = {
    find: jest.fn().mockResolvedValue(opts.concessions ?? []),
    update: jest.fn().mockResolvedValue({ affected: 1 }),
  };
  const names = {
    label: (_action: string, binding?: Record<string, string>) =>
      Promise.resolve(binding ? { ...binding, id: 'flui-managed' } : binding),
    alsoTaken: async () =>
      (opts.databases ?? []).map((id) => ({ id, label: id })),
    holdsRealData: async () => opts.realData ?? false,
    told: async (_action: string, _binding: unknown, body: unknown) => body,
    assertDataSaid: async (): Promise<void> => undefined,
  };
  const svc = new ActionCycleService(
    proposals as never,
    concessions as never,
    {} as never,
    { get: () => 'https://console.test' } as never,
    (opts.names ?? names) as never,
  );
  return { svc, saved, concessions, proposals, names };
}

const attempt = {
  decl: REMOVE,
  ownerUserId: 'u1',
  keyId: 'k1',
  method: 'DELETE',
  path: '/applications/a1/install',
  params: { id: 'a1' },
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
      binding: { id: 'a1' },
      revokedAt: null,
    };
    const { svc, saved, concessions } = service({ concessions: [standing] });

    await expect(svc.authorize(attempt)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(concessions.find).not.toHaveBeenCalled();
    expect(saved[0]?.offersAlways).toBe(false);
    expect(saved[0]?.sentence).toBe('remove application flui-managed for good');
    expect(saved[0]?.binding).toEqual({ id: 'a1' });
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
      'in project "Shop", on cluster "milan", not the one of the original';
    expect(saved[0].sentence).toContain(`— ${where}, copying`);
    expect(saved[0].consequence).toBe(`It is copied. It goes ${where}.`);
  });

  it('asks nobody for what would be refused anyway', async () => {
    const { svc, proposals, names } = service({});
    names.assertDataSaid = () => Promise.reject(new Error('not said'));
    await expect(svc.authorize(attempt)).rejects.toThrow('not said');
    expect(proposals.findOne).not.toHaveBeenCalled();
    expect(proposals.save).not.toHaveBeenCalled();
  });

  it('spends no yes on a copy of other data, from elsewhere or to elsewhere', async () => {
    const digest = async (more: object) => {
      const { svc, proposals } = service({});
      const body = {
        confirm: 'Shop',
        databases: [{ component: 'db', use: 'copy', from: 'live' }],
        ...more,
      };
      await svc.authorize({ ...attempt, body }).catch(() => undefined);
      return proposals.findOne.mock.calls[0][0].where.argsDigest;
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

  it('asks again when more databases would go than when it was allowed', async () => {
    const digest = async (databases: string[]) => {
      const { svc, proposals } = service({ databases });
      await svc.authorize(attempt).catch(() => undefined);
      return proposals.findOne.mock.calls[0][0].where.argsDigest;
    };
    expect(await digest(['a'])).toBe(await digest(['a']));
    expect(await digest(['a', 'b'])).not.toBe(await digest(['a']));
  });

  it('raises no request when what would go could not be read', async () => {
    const { svc, saved, names } = service({});
    names.alsoTaken = () => Promise.reject(new Error('not readable'));
    await expect(svc.authorize(attempt)).rejects.toThrow('not readable');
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
      svc.decideProposal('p1', 'u1', PROPOSAL_DECISION.ALWAYS),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('asks an expired question again in today’s words, under the same id', async () => {
    const { svc, saved } = service({
      proposal: {
        id: 'p-old',
        ownerUserId: 'u1',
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
  const params = { projectId: 'p', stackId: 's' };
  const RETRY: ActionCycleDecl = {
    action: 'POST /projects/:projectId/stacks/:stackId/cloning/retry',
    bind: ['projectId', 'stackId'],
    sentence: 'go on making stack {stackId}',
    consequence: 'What stopped is started again.',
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
    const { svc, saved } = service({ concessions: [standing], names });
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
    everyTime: { asks: asksForInstances, consequence: 'The data is lost.' },
  };
  const params = { projectId: 'p', stackId: 's' };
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
