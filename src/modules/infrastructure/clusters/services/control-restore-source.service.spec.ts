import { ControlRestoreSourceService } from './control-restore-source.service';
import { ClusterStatus, ClusterType } from '../entities/cluster.entity';

type Clause = { sql: string; params: Record<string, unknown> };

function recordingAppRepo(clauses: Clause[], apps: unknown[]) {
  return {
    createQueryBuilder: jest.fn(() => {
      const qb: Record<string, unknown> = {};
      const record = (sql: string, params: Record<string, unknown> = {}) => {
        clauses.push({ sql, params });
        return qb;
      };
      qb.where = jest.fn(record);
      qb.orWhere = jest.fn(record);
      qb.getMany = jest.fn(async () => apps);
      return qb;
    }),
  };
}

function control(id: string, status: ClusterStatus, createdAt: string) {
  return {
    id,
    name: `control-${id}`,
    clusterType: ClusterType.CONTROL,
    status,
    createdAt: new Date(createdAt),
  };
}

describe('ControlRestoreSourceService', () => {
  const retired = control('old', ClusterStatus.DELETED, '2026-12-14T21:09:45Z');
  const live = control('new', ClusterStatus.READY, '2026-12-14T22:41:18Z');

  function build(apps: unknown[], clauses: Clause[] = []) {
    const clusterRepo = { find: jest.fn(async () => [live, retired]) };
    return new ControlRestoreSourceService(
      clusterRepo as never,
      recordingAppRepo(clauses, apps) as never,
      { find: jest.fn(async () => []) } as never,
    );
  }

  it('never binds one placeholder to the uuid column and to JSON text', async () => {
    const clauses: Clause[] = [];
    await build([], clauses).resolve();

    const placeholdersIn = (pattern: RegExp) =>
      new Set(
        clauses.flatMap((c) =>
          c.sql
            .split(/\b(?:AND|OR)\b/)
            .filter((part) => pattern.test(part))
            .flatMap((part) => [...part.matchAll(/:(\w+)/g)].map((m) => m[1])),
        ),
      );
    const uuid = placeholdersIn(/"clusterId"\s*=/);
    const text = placeholdersIn(/->>/);

    expect(uuid.size).toBeGreaterThan(0);
    expect(text.size).toBeGreaterThan(0);
    expect([...uuid].filter((name) => text.has(name))).toEqual([]);
  });

  it('offers the retired control cluster with the applications it can bring back', async () => {
    const apps = [
      { id: 'a1', name: 'probe', metadata: {} },
      { id: 'a2', name: 'db', metadata: {} },
    ];
    const pair = await build(apps).resolve();

    expect('refusal' in pair).toBe(false);
    if ('refusal' in pair) return;
    expect(pair.to.id).toBe('new');
    expect(pair.candidates).toHaveLength(1);
    expect(pair.candidates[0]).toEqual(
      expect.objectContaining({ id: 'old', retired: true, applications: 2 }),
    );
  });
});
