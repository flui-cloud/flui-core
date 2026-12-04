jest.mock('@kubernetes/client-node', () => ({}));
import { NodeAccessService } from './node-access.service';
import { NEW_ADDRESS_ALERT, NEW_ADDRESS_FINGERPRINT } from './node-access.core';

interface Row {
  id: string;
  clusterId: string;
  address: string;
  known: boolean;
  knownAt: Date | null;
  knownBy: string | null;
  firstSeenAt: Date;
  lastSeenAt: Date;
  lastNode: string;
  lastUser: string;
}

const NOW = new Date('2026-12-04T17:00:00Z');

function setup(result: Array<{ metric: Record<string, string> }>) {
  const rows: Row[] = [];
  const matches = (row: Row, where: Record<string, unknown>) =>
    Object.entries(where).every(([k, v]) => {
      const value = (row as unknown as Record<string, unknown>)[k];
      const inList = (v as { _value?: unknown[] })?._value;
      return Array.isArray(inList) ? inList.includes(value) : value === v;
    });
  const addresses = {
    find: jest.fn(async ({ where }: { where: unknown }) => {
      const clauses = (Array.isArray(where) ? where : [where]) as Array<
        Record<string, unknown>
      >;
      return rows.filter((r) => clauses.some((c) => matches(r, c)));
    }),
    findOne: jest.fn(
      async ({ where }: { where: { id: string } }) =>
        rows.find((r) => r.id === where.id) ?? null,
    ),
    update: jest.fn(async (id: string, patch: Partial<Row>) => {
      Object.assign(rows.find((r) => r.id === id)!, patch);
    }),
    save: jest.fn(async (row: Row) => row),
    createQueryBuilder: () => {
      let values: Omit<Row, 'id' | 'knownBy'>;
      const qb = {
        insert: () => qb,
        values: (v: typeof values) => {
          values = v;
          return qb;
        },
        orIgnore: () => qb,
        execute: async () => {
          rows.push({ id: `r${rows.length + 1}`, knownBy: null, ...values });
        },
      };
      return qb;
    },
  };
  const open = new Map<string, Date>();
  const recorded: Array<{ fingerprint: string; status: string }> = [];
  const alerts = {
    openEpisodes: jest.fn(async (prefix: string) => {
      return new Map([...open].filter(([f]) => f.startsWith(prefix)));
    }),
    record: jest.fn(
      async (
        batch: Array<{ fingerprint: string; status: string; startsAt: Date }>,
      ) => {
        const transitions = [];
        for (const a of batch) {
          recorded.push({ fingerprint: a.fingerprint, status: a.status });
          const wasOpen = open.has(a.fingerprint);
          if (a.status === 'firing') {
            open.set(a.fingerprint, a.startsAt);
            if (!wasOpen) transitions.push({ kind: 'fired', event: a });
          } else if (wasOpen) {
            open.delete(a.fingerprint);
            transitions.push({ kind: 'resolved', event: a });
          }
        }
        return transitions;
      },
    ),
  };
  const routing = { deliver: jest.fn(async () => undefined) };
  const service = new NodeAccessService(
    addresses as never,
    {
      find: jest.fn().mockResolvedValue([{ id: 'c1', name: 'control' }]),
    } as never,
    {
      find: jest
        .fn()
        .mockResolvedValue([
          { ipAddress: '198.51.100.10', privateIp: '10.0.0.2' },
        ]),
    } as never,
    { find: jest.fn().mockResolvedValue([]) } as never,
    {
      queryInstant: jest.fn().mockResolvedValue({ data: { result } }),
    } as never,
    alerts as never,
    routing as never,
  );
  return { service, rows, recorded, routing };
}

const login = (source_ip: string, key_type = 'ED25519-CERT') => ({
  metric: {
    cluster_id: 'c1',
    hostname: 'master-1',
    user: 'root',
    source_ip,
    method: 'publickey',
    key_type,
  },
});

describe('NodeAccessService', () => {
  it('raises one alert for a new public address, repeats it while unknown and closes it once known', async () => {
    const { service, rows, recorded, routing } = setup([
      login('203.0.113.7'),
      login('10.42.0.17'),
      login('198.51.100.10'),
    ]);

    await service.sync(NOW);
    expect(rows.map((r) => [r.address, r.known])).toEqual([
      ['203.0.113.7', false],
      ['10.42.0.17', true],
      ['198.51.100.10', true],
    ]);
    const fingerprint = `${NEW_ADDRESS_FINGERPRINT}${rows[0].id}`;
    expect(recorded).toEqual([{ fingerprint, status: 'firing' }]);
    expect(routing.deliver).toHaveBeenCalledTimes(1);
    expect(routing.deliver).toHaveBeenCalledWith(
      'fired',
      expect.objectContaining({
        alertname: NEW_ADDRESS_ALERT,
        severity: 'warning',
        fluiKind: 'node',
        nodeInstance: 'master-1',
      }),
    );

    await service.sync(NOW);
    expect(recorded).toHaveLength(2);
    expect(routing.deliver).toHaveBeenCalledTimes(1);

    await service.markKnown(rows[0].id, 'u1', NOW);
    expect(rows[0]).toMatchObject({ known: true, knownBy: 'u1' });
    expect(recorded.at(-1)).toEqual({ fingerprint, status: 'resolved' });
    expect(routing.deliver).toHaveBeenLastCalledWith(
      'resolved',
      expect.objectContaining({ fingerprint }),
    );

    await service.sync(NOW);
    expect(recorded).toHaveLength(3);
  });

  it('announces nothing for a plain key from a new address, whose own alert is already critical', async () => {
    const { service, rows, recorded } = setup([
      login('203.0.113.7', 'ED25519'),
    ]);
    await service.sync(NOW);
    expect(rows[0]).toMatchObject({ address: '203.0.113.7', known: false });
    expect(recorded).toEqual([]);
  });
});
