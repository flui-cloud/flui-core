import { ClusterStatus } from '../../infrastructure/clusters/entities/cluster.entity';
import { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ApplicationStatus } from '../../applications/enums/application-status.enum';
import { BackupJobEntity } from '../entities/backup-job.entity';
import { BackupPolicyDestinationEntity } from '../entities/backup-policy-destination.entity';
import { BackupPolicyEntity } from '../entities/backup-policy.entity';
import { BackupEngineClass } from '../enums/backup-engine-class.enum';
import { DestinationRole } from '../enums/destination-role.enum';
import { DestinationUsesService } from './destination-uses.service';

jest.mock('@kubernetes/client-node', () => ({}));

const CLUSTERS = [
  { id: 'live', name: 'prod', status: ClusterStatus.READY },
  { id: 'lost', name: 'far', status: ClusterStatus.LOST },
  { id: 'gone', name: 'old', status: ClusterStatus.DELETED },
];

function uses(
  policy: Record<string, unknown>,
  rows: Map<unknown, unknown[]> = new Map(),
) {
  const found = new Map<unknown, unknown[]>([
    [ClusterEntity, CLUSTERS],
    [
      BackupPolicyEntity,
      [
        {
          id: 'p1',
          name: 'nightly',
          clusterId: 'live',
          enabled: true,
          engineClass: BackupEngineClass.VOLUME_COPY,
          scopeSelector: {},
          destinations: [{ destinationId: 'd1' }],
          ...policy,
        },
      ],
    ],
    [
      BackupPolicyDestinationEntity,
      [{ policyId: 'p1', destinationId: 'd1', role: DestinationRole.PRIMARY }],
    ],
    ...rows,
  ]);
  const db = {
    find: async (entity: unknown) => found.get(entity) ?? [],
    query: async () => [],
  };
  return new DestinationUsesService({
    supports: () => true,
    forEngine: (engine: string) => ({ pointInTime: engine !== 'mariadb' }),
  } as never).of(db as never, 'd1');
}

const database = { enabled: false, engineClass: BackupEngineClass.DATABASE };

describe('who still uses a backup destination', () => {
  it.each([
    ['an active schedule', {}],
    ['one on a cluster that may come back', { clusterId: 'lost' }],
    ['a paused database that goes on sending', { ...database, engine: 'pg' }],
    [
      'the backup of Flui itself, wherever it ran',
      { engineClass: BackupEngineClass.PLATFORM, clusterId: 'gone' },
    ],
  ])('counts %s', async (_what, policy) => {
    const { usedBy, leaving } = await uses(policy);
    expect(usedBy.map((u) => u.name)).toEqual(['nightly']);
    expect(leaving).toEqual([]);
  });

  it.each([
    ['a schedule of a deleted cluster', { clusterId: 'gone' }],
    ['one of a cluster nobody remembers', { clusterId: 'unknown' }],
    ['a paused schedule', { enabled: false }],
    ['a paused database with dumps only', { ...database, engine: 'mariadb' }],
  ])('leaves out %s, which goes with it', async (_what, policy) => {
    const { usedBy, leaving } = await uses(policy);
    expect(usedBy).toEqual([]);
    expect(leaving.map((p) => p.id)).toEqual(['p1']);
  });

  it('leaves out the schedule of a deleted application', async () => {
    const { usedBy } = await uses(
      { scopeSelector: { applicationIds: ['a1'] } },
      new Map([
        [
          ApplicationEntity,
          [{ id: 'a1', name: 'shop', status: ApplicationStatus.DELETED }],
        ],
      ]),
    );
    expect(usedBy).toEqual([]);
  });

  it('counts a run in progress of a paused schedule, but not on a deleted cluster', async () => {
    const run = (clusterId: string) =>
      new Map([[BackupJobEntity, [{ id: 'j1', policyId: 'p1', clusterId }]]]);
    const running = await uses({ enabled: false }, run('live'));
    expect(running.usedBy).toEqual([
      { kind: 'backup-running', id: 'j1', name: 'nightly', cluster: 'prod' },
    ]);
    const stale = await uses({ clusterId: 'gone' }, run('gone'));
    expect(stale.usedBy).toEqual([]);
  });
});
