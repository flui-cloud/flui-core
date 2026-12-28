import { GithubBuildRows } from './github-build-rows';

type Row = Record<string, unknown> & { id: string };

function setup(rows: Row[] = []) {
  const asked: [string, ...unknown[]][] = [];
  const qb: Record<string, unknown> = {
    getOne: async () => null,
    getMany: async () => [],
    execute: async () => ({ affected: 0 }),
  };
  for (const step of [
    'where',
    'andWhere',
    'orderBy',
    'addOrderBy',
    'limit',
    'update',
    'set',
  ])
    qb[step] = (...args: unknown[]) => {
      asked.push([step, ...args]);
      return qb;
    };
  const builds = new GithubBuildRows({
    createQueryBuilder: () => qb,
    findOne: async () => rows[0] ?? null,
    create: (row: object) => row,
    save: async (row: object) => {
      const saved = { id: `b${rows.length + 1}`, ...row } as Row;
      rows.push(saved);
      return saved;
    },
    update: async (id: string, patch: object) => {
      Object.assign(rows.find((r) => r.id === id)!, patch);
    },
  } as never);
  return { builds, rows, asked };
}

const REPORT = {
  outcome: 'success' as const,
  commitSha: 'c1',
  branch: 'main',
  runId: '9',
  imageRef: 'ghcr.io/acme/shop:c1',
};

describe('the newest build of a branch', () => {
  it('is the one with the highest run number, not the one that sorts last as text', async () => {
    const { builds, asked } = setup();
    await builds.newestAccepted('a1', 'main', '10');
    expect(asked).toContainEqual([
      'orderBy',
      'LENGTH(b.externalRunId)',
      'DESC',
    ]);
    expect(asked).toContainEqual(['addOrderBy', 'b.externalRunId', 'DESC']);
  });
});

describe('a build GitHub has not confirmed', () => {
  it('is recorded with the reason, and keeps the last one', async () => {
    const { builds, rows } = setup();
    await builds.recordUnconfirmed('a1', REPORT, 'GitHub did not answer');
    await builds.recordUnconfirmed('a1', REPORT, 'GitHub refused');
    expect(rows).toEqual([
      expect.objectContaining({
        status: 'PENDING',
        errorMessage: 'GitHub refused',
        imageRef: REPORT.imageRef,
      }),
    ]);
  });

  it('marks the build somebody asked for as reported, rather than adding another', async () => {
    const { builds, rows } = setup([
      { id: 'b1', status: 'PENDING', commitSha: 'c1' },
    ]);
    await builds.recordUnconfirmed('a1', REPORT, 'GitHub did not answer');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      externalRunId: '9',
      errorMessage: 'GitHub did not answer',
    });
  });

  it('says nothing over a build already settled', async () => {
    const { builds, rows } = setup([{ id: 'b1', status: 'COMPLETED' }]);
    await builds.recordUnconfirmed('a1', REPORT, 'GitHub did not answer');
    expect(rows).toEqual([{ id: 'b1', status: 'COMPLETED' }]);
  });
});
