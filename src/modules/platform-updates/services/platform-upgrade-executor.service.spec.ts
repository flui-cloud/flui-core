jest.mock('@kubernetes/client-node', () => ({}));

import { PlatformUpgradeExecutorService } from './platform-upgrade-executor.service';
import { PlatformUpgradeChecksService } from './platform-upgrade-checks.service';
import { PlatformUpgradeRecordsService } from './platform-upgrade-records.service';
import { OperationStatus } from '../../infrastructure/servers/entities/infrastructure-operations.entity';
import { BackupJobStatus } from '../../backups/enums/backup-job.enum';
import {
  PlatformUpgradeMetadata,
  UpgradePhaseKey,
  UpgradePhaseStatus,
} from '../interfaces/platform-upgrade.interface';
import { continuedAfterRestart } from '../utils/upgrade-state.util';

const TARGET = '99.0.0';
const K3S = 'v1.36.1+k3s1';

function metadata(
  over: {
    statuses?: Partial<Record<UpgradePhaseKey, UpgradePhaseStatus>>;
    apiMoves?: boolean;
    withoutBackup?: boolean;
    migrations?: number;
  } = {},
): PlatformUpgradeMetadata {
  const s = over.statuses ?? {};
  return {
    schema: 2,
    planId: 'plan-1',
    fromVersion: '1.0.0',
    targetVersion: TARGET,
    bootstrapRef: 'ref-99',
    k3sVersion: K3S,
    migrations: over.migrations ?? 0,
    withoutBackup: over.withoutBackup ?? false,
    components: [
      {
        key: 'fluiWeb',
        name: 'Flui Web',
        fromVersion: '1.0.0',
        targetVersion: TARGET,
        imageRef: `web:${TARGET}`,
        status: 'pending',
      },
      {
        key: 'fluiApi',
        name: 'Flui API',
        fromVersion: '1.0.0',
        targetVersion: TARGET,
        imageRef: `api:${TARGET}`,
        status: over.apiMoves ? 'pending' : 'skipped',
      },
    ],
    phases: [
      {
        key: 'backup',
        title: 'Backup',
        status: over.withoutBackup ? 'skipped' : (s.backup ?? 'pending'),
        policyId: 'pol-1',
      },
      {
        key: 'manifests',
        title: 'Manifests',
        status: s.manifests ?? 'pending',
        clusters: [
          {
            clusterId: 'ctl',
            clusterName: 'control',
            clusterType: 'control',
            planId: 'mp-ctl',
            approved: [{ name: 'a.yaml', action: 'replace', releaseSha: '1' }],
            status: s.manifests === 'done' ? 'done' : 'pending',
          },
          {
            clusterId: 'w1',
            clusterName: 'work-1',
            clusterType: 'workload',
            planId: 'mp-w1',
            approved: [{ name: 'a.yaml', action: 'replace', releaseSha: '1' }],
            status: s.manifests === 'done' ? 'done' : 'pending',
          },
        ],
      },
      { key: 'images', title: 'Images', status: s.images ?? 'pending' },
      {
        key: 'k3s',
        title: 'K3s',
        status: s.k3s ?? 'pending',
        clusters: [
          {
            clusterId: 'w1',
            clusterName: 'work-1',
            clusterType: 'workload',
            status: s.k3s === 'done' ? 'done' : 'pending',
          },
          {
            clusterId: 'ctl',
            clusterName: 'control',
            clusterType: 'control',
            status: s.k3s === 'done' ? 'done' : 'pending',
          },
        ],
      },
      { key: 'verify', title: 'Verify', status: s.verify ?? 'pending' },
    ],
  };
}

interface Setup {
  meta?: PlatformUpgradeMetadata;
  runningVersion?: string;
  backupStatus?: BackupJobStatus;
  lateFiles?: Array<{ name: string; action: string }>;
  freshFiles?: Array<{ name: string; action: string; releaseSha: string }>;
  webInstalled?: string;
  k3sFailsOn?: string;
  verifyFails?: boolean;
  status?: OperationStatus;
  pinFails?: boolean;
  apiRunning?: string;
  declaredStale?: boolean;
  userId?: string | null;
  policyOwner?: string | null;
  backupJobs?: Record<string, BackupJobStatus>;
  certificateChanges?: Record<string, string[]>;
  certificatesFailOn?: string;
  certificatesUnsupported?: boolean;
  goneClusters?: string[];
  addressesFail?: boolean;
  /** The declarations stop on changed copies of the component manifests. */
  pinLeftAlone?: boolean;
}

function build(setup: Setup = {}) {
  const calls: string[] = [];
  let row: any = {
    id: 'op-1',
    status: setup.status ?? OperationStatus.PENDING,
    userId:
      setup.userId === undefined
        ? '11111111-1111-4111-8111-111111111111'
        : setup.userId,
    metadata: setup.meta ?? metadata(),
  };
  const clone = (v: unknown) => JSON.parse(JSON.stringify(v));
  const operations = {
    findOne: jest.fn(() => Promise.resolve(clone(row))),
    save: jest.fn((v) => {
      row = clone(v);
      return Promise.resolve(v);
    }),
    update: jest.fn((_id, patch) => {
      row = { ...row, ...clone(patch) };
      return Promise.resolve();
    }),
  };
  const backupJobs = {
    findOne: jest.fn(({ where }) =>
      Promise.resolve({
        id: where.id,
        status:
          setup.backupJobs?.[where.id] ??
          setup.backupStatus ??
          BackupJobStatus.COMPLETED,
        errorMessage: 'bucket unreachable',
      }),
    ),
  };
  const clusters = {
    findOne: jest.fn(({ where }) =>
      Promise.resolve({
        id: where.id,
        name: where.id,
        kubeconfigEncrypted: 'enc',
      }),
    ),
    find: jest.fn().mockResolvedValue([
      {
        id: 'ctl',
        name: 'control',
        clusterType: 'control',
        kubeconfigEncrypted: 'e',
      },
      {
        id: 'w1',
        name: 'work-1',
        clusterType: 'workload',
        kubeconfigEncrypted: 'e',
      },
    ]),
  };
  const backupJobsService = {
    createOnDemand: jest.fn((userId: string) => {
      calls.push(`backup:${userId}`);
      return Promise.resolve({ id: 'job-1' });
    }),
  };
  const declaredImages = {
    pin: jest.fn((image: string) => {
      calls.push(`declare:${image}`);
      if (setup.pinLeftAlone) {
        const file = image.startsWith('api:')
          ? '09-flui-api.yaml'
          : '10-flui-web.yaml';
        return Promise.resolve({
          pinned: false,
          outcome: 'failed',
          files: [],
          reason: `left alone — ${file}: may declare it, but no published release reproduces its copy`,
          leftAlone: [file],
        });
      }
      return Promise.resolve(
        setup.pinFails
          ? {
              pinned: false,
              outcome: 'failed',
              files: [],
              reason: '09-flui-api.yaml could not be read back',
            }
          : { pinned: true, outcome: 'written', files: ['09-flui-api.yaml'] },
      );
    }),
    check: jest.fn(() =>
      Promise.resolve(
        setup.declaredStale
          ? { pinned: false, outcome: 'failed', files: [], reason: 'stale' }
          : { pinned: true, outcome: 'already', files: ['09-flui-api.yaml'] },
      ),
    ),
  };
  const addresses = {
    pin: jest.fn((clusterId: string) => {
      calls.push(`addresses:${clusterId}`);
      return Promise.resolve(
        setup.addressesFail
          ? {
              pinned: false,
              reason: '12-flui-web-config.yaml: the lock is held',
            }
          : { pinned: true },
      );
    }),
  };
  const policies = {
    findOne: jest.fn(() =>
      Promise.resolve(
        setup.policyOwner === null
          ? null
          : {
              id: 'pol-1',
              userId:
                setup.policyOwner ?? '22222222-2222-4222-8222-222222222222',
            },
      ),
    ),
  };
  const manifests = {
    plan: jest.fn(({ clusterId, only }) =>
      Promise.resolve({
        planId: `fresh-${clusterId}`,
        entries: (only ? (setup.lateFiles ?? []) : setup.freshFiles) ?? [
          { name: 'a.yaml', action: 'replace', releaseSha: '1' },
        ],
      }),
    ),
    apply: jest.fn(({ clusterId, only }) => {
      if (only) return Promise.resolve({ wrote: [], backupPath: '/b' });
      calls.push(`manifests:${clusterId}`);
      return Promise.resolve({ wrote: ['a.yaml'], backupPath: '/b' });
    }),
  };
  const images = {
    rollout: jest.fn((c) => {
      calls.push(`image:${c.key}`);
      return Promise.resolve();
    }),
    replaceControlPlane: jest.fn(() => {
      calls.push('image:fluiApi');
      return Promise.resolve();
    }),
  };
  const platformUpdates = {
    getStatus: jest.fn().mockResolvedValue({
      components: [
        { key: 'fluiWeb', installedVersion: setup.webInstalled ?? '1.0.0' },
        { key: 'fluiApi', installedVersion: '1.0.0' },
      ],
    }),
    componentAppIds: jest.fn().mockResolvedValue(
      new Map([
        ['fluiWeb', 'app-web'],
        ['fluiApi', 'app-api'],
      ]),
    ),
  };
  const upgraded = new Set<string>();
  const k3s = {
    plan: jest.fn(),
    run: jest.fn((_op: string, clusterId: string) => {
      calls.push(`k3s:${clusterId}`);
      upgraded.add(clusterId);
      if (clusterId === setup.k3sFailsOn) {
        return Promise.reject(new Error('node ctl-1 failed the upgrade'));
      }
      return Promise.resolve({ status: 'done' });
    }),
  };
  k3s.plan = jest.fn((clusterId: string) =>
    Promise.resolve([
      {
        clusterId,
        clusterName: clusterId,
        clusterType: 'workload',
        upToDate: upgraded.has(clusterId) && !setup.verifyFails,
        steps: [],
        nodes: [
          {
            name: `${clusterId}-1`,
            role: 'server',
            kubeletVersion: K3S,
            ready: true,
          },
        ],
        controller: { installed: true, ready: true },
        blockers: [],
      },
    ]),
  ) as never;
  const masters = {
    updatableClusters: jest.fn().mockResolvedValue([
      { id: 'ctl', name: 'control', clusterType: 'control' },
      { id: 'w1', name: 'work-1', clusterType: 'workload' },
    ]),
    goneClusterIds: jest.fn((ids: string[]) =>
      Promise.resolve(
        new Set(ids.filter((id) => setup.goneClusters?.includes(id))),
      ),
    ),
  };
  const change = (name: string) => ({
    deployment: 'cert-manager',
    name,
    from: 'quay.io/jetstack/cert-manager-controller:v1.17.1',
    to: 'quay.io/jetstack/cert-manager-controller:v1.21.3',
  });
  const certificates = {
    plan: jest.fn((clusterId: string) =>
      Promise.resolve({
        supported: !setup.certificatesUnsupported,
        changes: (setup.certificateChanges?.[clusterId] ?? []).map(change),
      }),
    ),
    run: jest.fn((clusterId: string) => {
      if (setup.certificatesUnsupported) return Promise.resolve(null);
      const behind = setup.certificateChanges?.[clusterId] ?? [];
      if (behind.length === 0) return Promise.resolve([]);
      calls.push(`certificates:${clusterId}`);
      if (clusterId === setup.certificatesFailOn) {
        return Promise.reject(
          new Error(
            'The cert-manager module stopped with status 1: helm failed',
          ),
        );
      }
      return Promise.resolve(
        (setup.certificateChanges?.[clusterId] ?? []).map(change),
      );
    }),
  };
  const encryption = { decrypt: jest.fn(() => 'kubeconfig') };
  const apiSizing = {
    reconcile: jest.fn(() => {
      calls.push('api-sizing');
      return Promise.resolve();
    }),
  };

  const checks = new PlatformUpgradeChecksService(
    clusters as never,
    k3s as never,
    {} as never,
    encryption as never,
    declaredImages as never,
  );
  const service = new PlatformUpgradeExecutorService(
    backupJobs as never,
    policies as never,
    new PlatformUpgradeRecordsService(operations as never),
    backupJobsService as never,
    manifests as never,
    images as never,
    platformUpdates as never,
    k3s as never,
    declaredImages as never,
    checks,
    masters as never,
    certificates as never,
    addresses as never,
    apiSizing as never,
  );
  service.sleep = () => Promise.resolve();
  service.runningVersion = setup.runningVersion ?? TARGET;
  checks.systemPort = () => ({
    deployments: () =>
      Promise.resolve(
        setup.verifyFails
          ? [{ namespace: 'kube-system', name: 'traefik', available: false }]
          : [{ namespace: 'kube-system', name: 'traefik', available: true }],
      ),
    deployment: () =>
      Promise.resolve({
        images: [setup.apiRunning ?? `api:${TARGET}`],
        available: true,
      }),
  });
  return {
    service,
    calls,
    row: () => row as { status: string; metadata: PlatformUpgradeMetadata },
    manifests,
    images,
    backupJobsService,
    k3s,
    declaredImages,
    apiSizing,
    certificates,
    masters,
    clusters,
    addresses,
  };
}

const phaseStatus = (meta: PlatformUpgradeMetadata) =>
  meta.phases.map((p) => [p.key, p.status]);

describe('PlatformUpgradeExecutorService', () => {
  it('runs backup, manifests (control first), images, K3s (control last) and checks, then completes', async () => {
    const { service, calls, row } = build();
    await service.execute('op-1');

    expect(calls).toEqual([
      'backup:11111111-1111-4111-8111-111111111111',
      'manifests:ctl',
      'manifests:w1',
      'api-sizing',
      'image:fluiWeb',
      'k3s:w1',
      `declare:web:${TARGET}`,
      'addresses:ctl',
      'k3s:ctl',
      `declare:web:${TARGET}`,
    ]);
    expect(row().status).toBe(OperationStatus.COMPLETED);
    expect(phaseStatus(row().metadata)).toEqual([
      ['backup', 'done'],
      ['manifests', 'done'],
      ['images', 'done'],
      ['k3s', 'done'],
      ['certificates', 'done'],
      ['verify', 'done'],
    ]);
    expect(row().metadata.phases[0].backupJobId).toBe('job-1');
  });

  it('brings cert-manager forward after K3s, workload clusters first, and records what moved', async () => {
    const { service, calls, row } = build({
      certificateChanges: {
        w1: ['cert-manager'],
        ctl: ['cert-manager'],
      },
    });
    await service.execute('op-1');

    expect(calls.slice(calls.indexOf('k3s:ctl'))).toEqual([
      'k3s:ctl',
      'certificates:w1',
      'certificates:ctl',
      `declare:web:${TARGET}`,
    ]);
    const phase = row().metadata.phases.find((p) => p.key === 'certificates');
    expect(phase?.clusters?.map((c) => [c.clusterId, c.status])).toEqual([
      ['w1', 'done'],
      ['ctl', 'done'],
    ]);
    expect(phase?.clusters?.[0].changes).toEqual([
      'cert-manager v1.17.1 → v1.21.3',
    ]);
    expect(row().status).toBe(OperationStatus.COMPLETED);
  });

  it('adds the phase to an update planned by an API that did not have it', async () => {
    const { service, row, masters } = build({
      meta: metadata({
        statuses: { backup: 'done', manifests: 'done', images: 'done' },
      }),
    });
    await service.execute('op-1');

    const meta = row().metadata;
    expect(meta.phases.map((p) => p.key)).toEqual([
      'backup',
      'manifests',
      'images',
      'k3s',
      'certificates',
      'verify',
    ]);
    expect(meta.operationSteps).toHaveLength(6);
    expect(masters.updatableClusters).toHaveBeenCalledTimes(1);
    expect(row().status).toBe(OperationStatus.COMPLETED);
  });

  it('skips a cluster deleted since the plan, in every phase still to run, and says why', async () => {
    const { service, calls, row, masters, clusters } = build({
      goneClusters: ['w1'],
      certificateChanges: { w1: ['cert-manager'], ctl: ['cert-manager'] },
    });
    masters.updatableClusters.mockResolvedValue([
      { id: 'ctl', name: 'control', clusterType: 'control' },
    ]);
    clusters.find.mockResolvedValue([
      {
        id: 'ctl',
        name: 'control',
        clusterType: 'control',
        kubeconfigEncrypted: 'e',
      },
    ]);
    await service.execute('op-1');

    expect(calls).not.toContain('manifests:w1');
    expect(calls).not.toContain('k3s:w1');
    expect(calls).not.toContain('certificates:w1');
    expect(calls).toContain('certificates:ctl');
    const meta = row().metadata;
    for (const key of ['manifests', 'k3s']) {
      const w1 = meta.phases
        .find((p) => p.key === key)
        ?.clusters?.find((c) => c.clusterId === 'w1');
      expect(w1?.status).toBe('skipped');
      expect(w1?.note).toMatch(/Deleted while the update ran/);
    }
    expect(
      meta.phases
        .find((p) => p.key === 'certificates')
        ?.clusters?.map((c) => c.clusterId),
    ).toEqual(['ctl']);
    expect(row().status).toBe(OperationStatus.COMPLETED);
  });

  it('takes in a cluster added since the plan for cert-manager only', async () => {
    const { service, calls, row, masters } = build({
      certificateChanges: { w2: ['cert-manager'] },
    });
    masters.updatableClusters.mockResolvedValue([
      { id: 'ctl', name: 'control', clusterType: 'control' },
      { id: 'w1', name: 'work-1', clusterType: 'workload' },
      { id: 'w2', name: 'work-2', clusterType: 'workload' },
    ]);
    await service.execute('op-1');

    expect(calls).not.toContain('manifests:w2');
    expect(calls).toContain('certificates:w2');
    const order = row()
      .metadata.phases.find((p) => p.key === 'certificates')
      ?.clusters?.map((c) => c.clusterId);
    expect(order?.at(-1)).toBe('ctl');
  });

  it('is not continued by an older copy of the API once the new one took over', async () => {
    const meta = metadata({
      apiMoves: true,
      statuses: { backup: 'done', manifests: 'done', images: 'done' },
    });
    meta.components = meta.components.map((c) =>
      c.key === 'fluiApi' ? { ...c, status: 'done' } : c,
    );
    const { service, calls, row } = build({
      meta,
      status: OperationStatus.IN_PROGRESS,
      runningVersion: '1.0.0',
    });
    await service.execute('op-1');

    expect(calls).toEqual([]);
    expect(row().metadata.phases.find((p) => p.key === 'k3s')?.status).toBe(
      'pending',
    );
  });

  it('stops on the cluster whose cert-manager did not move, and says what to do', async () => {
    const { service, calls, row } = build({
      certificateChanges: {
        w1: ['cert-manager'],
        ctl: ['cert-manager'],
      },
      certificatesFailOn: 'w1',
    });
    await service.execute('op-1');

    expect(calls).not.toContain('certificates:ctl');
    const meta = row().metadata;
    expect(row().status).toBe(OperationStatus.FAILED);
    expect(meta.failedPhase).toBe('certificates');
    expect(meta.guidance).toMatch(/never downgraded/);
    const phase = meta.phases.find((p) => p.key === 'certificates');
    expect(phase?.clusters?.find((c) => c.clusterId === 'w1')?.status).toBe(
      'failed',
    );
  });

  it('leaves cert-manager alone when the release has no module to bring it forward', async () => {
    const { service, row, certificates } = build({
      certificatesUnsupported: true,
      certificateChanges: { w1: ['cert-manager'] },
    });
    await service.execute('op-1');

    expect(certificates.plan).not.toHaveBeenCalled();
    const phase = row().metadata.phases.find((p) => p.key === 'certificates');
    expect(phase?.clusters?.every((c) => c.status === 'skipped')).toBe(true);
    expect(row().status).toBe(OperationStatus.COMPLETED);
  });

  it('waits for what the manifests run to come back before moving on', async () => {
    const { service, manifests } = build();
    await service.execute('op-1');

    for (const [options] of manifests.apply.mock.calls) {
      expect(options.awaitRollout).toEqual({
        timeoutMs: 300_000,
        settleMs: 30_000,
      });
    }
    expect(manifests.apply).toHaveBeenCalledTimes(2);
  });

  it('puts the API back to its chosen size once the manifests are written', async () => {
    const { service, apiSizing } = build();
    await service.execute('op-1');
    expect(apiSizing.reconcile).toHaveBeenCalledTimes(1);
  });

  it('carries on with the update when the API cannot be resized', async () => {
    const { service, row, apiSizing } = build();
    apiSizing.reconcile.mockRejectedValueOnce(new Error('no leader'));
    await service.execute('op-1');
    expect(row().status).toBe(OperationStatus.COMPLETED);
    expect(phaseStatus(row().metadata)[1]).toEqual(['manifests', 'done']);
  });

  it('gives each phase a deadline while it runs', async () => {
    const { service, row, manifests } = build();
    let seen: string | undefined;
    manifests.apply.mockImplementationOnce(() => {
      seen = row().metadata.phases[1].deadlineAt;
      return Promise.resolve({ wrote: [], backupPath: '' });
    });
    const before = Date.now();
    await service.execute('op-1');
    expect(Date.parse(seen as string)).toBeGreaterThan(before);
    for (const p of row().metadata.phases) {
      expect(p.startedAt).toBeDefined();
    }
  });

  it('stops everything when the backup fails', async () => {
    const { service, calls, row } = build({
      backupStatus: BackupJobStatus.FAILED,
    });
    await service.execute('op-1');
    expect(calls).toEqual(['backup:11111111-1111-4111-8111-111111111111']);
    expect(row().status).toBe(OperationStatus.FAILED);
    expect(row().metadata.failedPhase).toBe('backup');
    expect(row().metadata.guidance).toMatch(/Nothing was changed/);
  });

  it('runs the platform backup as its owner when the update was started with the bootstrap key', async () => {
    const { service, calls } = build({ userId: 'cli-bootstrap' });
    await service.execute('op-1');
    expect(calls[0]).toBe('backup:22222222-2222-4222-8222-222222222222');
  });

  it('goes on without a backup only when that was acknowledged', async () => {
    const { service, backupJobsService, row } = build({
      meta: metadata({ withoutBackup: true }),
    });
    await service.execute('op-1');
    expect(backupJobsService.createOnDemand).not.toHaveBeenCalled();
    expect(row().status).toBe(OperationStatus.COMPLETED);
  });

  it('parks at the API: the old pod replaces it and does nothing more', async () => {
    const { service, calls, row } = build({
      meta: metadata({ apiMoves: true }),
      runningVersion: '1.0.0',
    });
    await service.execute('op-1');
    expect(calls.slice(-2)).toEqual(['image:fluiWeb', 'image:fluiApi']);
    expect(calls).not.toContain('k3s:w1');
    expect(row().status).toBe(OperationStatus.IN_PROGRESS);
    expect(row().metadata.awaitingSelfRestart).toBe(true);
    expect(row().metadata.phases[2].status).toBe('running');
  });

  it('continues in the new pod with K3s and the checks', async () => {
    const parked = metadata({
      apiMoves: true,
      statuses: { backup: 'done', manifests: 'done', images: 'running' },
    });
    parked.components = parked.components.map((c) => ({
      ...c,
      status: c.key === 'fluiApi' ? 'running' : 'done',
    }));
    const { service, calls, row } = build({
      meta: continuedAfterRestart(parked, new Date()),
      runningVersion: TARGET,
    });
    await service.execute('op-1');
    expect(calls).toEqual([
      'k3s:w1',
      `declare:api:${TARGET}`,
      `declare:web:${TARGET}`,
      'addresses:ctl',
      'k3s:ctl',
      `declare:api:${TARGET}`,
      `declare:web:${TARGET}`,
    ]);
    expect(row().status).toBe(OperationStatus.COMPLETED);
  });

  it('declares the new API on the master even when K3s has nothing to do', async () => {
    const parked = metadata({
      apiMoves: true,
      statuses: { backup: 'done', manifests: 'done', images: 'running' },
    });
    parked.components = parked.components.map((c) => ({
      ...c,
      status: c.key === 'fluiApi' ? 'running' : 'done',
    }));
    parked.phases = parked.phases.map((p) =>
      p.key === 'k3s' ? { ...p, status: 'skipped' as const } : p,
    );
    const { service, calls } = build({
      meta: continuedAfterRestart(parked, new Date()),
      runningVersion: TARGET,
    });
    service.now = (() => {
      let t = Date.now();
      return () => (t += 60 * 60_000);
    })();
    await service.execute('op-1');
    expect(calls).toContain(`declare:api:${TARGET}`);
    expect(calls).not.toContain('k3s:ctl');
  });

  it('does nothing twice: a rerun skips phases done and targets already reached', async () => {
    const { service, calls, manifests, row } = build({
      meta: metadata({ statuses: { backup: 'done' } }),
      freshFiles: [{ name: 'a.yaml', action: 'unchanged', releaseSha: '1' }],
      webInstalled: TARGET,
    });
    await service.execute('op-1');
    expect(manifests.apply).not.toHaveBeenCalled();
    expect(calls).toEqual([
      'k3s:w1',
      `declare:web:${TARGET}`,
      'addresses:ctl',
      'k3s:ctl',
      `declare:web:${TARGET}`,
    ]);
    expect(row().status).toBe(OperationStatus.COMPLETED);
  });

  it('refuses to write a manifest nobody previewed, and says where the copies are', async () => {
    const { service, manifests, row } = build({
      meta: metadata({ statuses: { backup: 'done' } }),
      freshFiles: [{ name: 'new.yaml', action: 'add', releaseSha: '7' }],
    });
    await service.execute('op-1');
    expect(manifests.apply).not.toHaveBeenCalled();
    expect(row().status).toBe(OperationStatus.FAILED);
    expect(row().metadata.failedPhase).toBe('manifests');
    expect(row().metadata.phases[1].clusters?.[0].status).toBe('failed');
    expect(row().metadata.guidance).toContain('flui-refresh-backup/mp-ctl');
  });

  it('keeps the cluster K3s reached, never downgrades, and names the backup once migrations ran', async () => {
    const { service, row } = build({
      meta: metadata({
        statuses: { backup: 'done', manifests: 'done', images: 'done' },
        migrations: 3,
      }),
      k3sFailsOn: 'ctl',
    });
    const meta = row().metadata;
    meta.phases[0].backupJobId = 'job-1';
    await service.execute('op-1');
    const after = row().metadata;
    expect(row().status).toBe(OperationStatus.FAILED);
    expect(after.failedPhase).toBe('k3s');
    expect(after.phases[3].clusters?.map((c) => c.status)).toEqual([
      'done',
      'failed',
    ]);
    expect(after.guidance).toMatch(/never downgraded/i);
    expect(after.guidance).toContain('job-1');
  });

  it('fails the checks when a system component is not available', async () => {
    const { service, row } = build({
      meta: metadata({
        statuses: {
          backup: 'done',
          manifests: 'done',
          images: 'done',
          k3s: 'done',
        },
      }),
      verifyFails: true,
    });
    service.now = (() => {
      let t = Date.now();
      return () => (t += 60 * 60_000);
    })();
    await service.execute('op-1');
    expect(row().status).toBe(OperationStatus.FAILED);
    expect(row().metadata.failedPhase).toBe('verify');
    const checks =
      row().metadata.phases.find((p) => p.key === 'verify')?.checks ?? [];
    expect(checks.some((c) => !c.ok && /traefik/i.test(c.name))).toBe(true);
  });

  it('finishes before the checks what the API it replaced left on the control master', async () => {
    const done = {
      backup: 'done',
      manifests: 'done',
      images: 'done',
    } as const;
    const late = build({
      meta: metadata({ statuses: done }),
      lateFiles: [{ name: '08-grafana.yaml', action: 'remove' }],
    });
    await late.service.execute('op-1');
    expect(late.manifests.apply).toHaveBeenCalledTimes(1);
    expect(late.manifests.apply.mock.calls[0][0]).toMatchObject({
      only: expect.arrayContaining(['08-grafana.yaml', '05-vmsingle.yaml']),
    });
    expect(late.row().status).toBe(OperationStatus.COMPLETED);

    const clean = build({ meta: metadata({ statuses: done }) });
    await clean.service.execute('op-1');
    expect(clean.manifests.apply).not.toHaveBeenCalled();
    expect(clean.row().status).toBe(OperationStatus.COMPLETED);
  });

  it('leaves an update that already stopped alone', async () => {
    const { service, calls, row } = build({ status: OperationStatus.FAILED });
    await service.execute('op-1');
    expect(calls).toEqual([]);
    expect(row().status).toBe(OperationStatus.FAILED);
  });

  it('declares the target API image on the control master before K3s restarts it', async () => {
    const { service, calls, declaredImages } = build({
      meta: metadata({
        apiMoves: true,
        statuses: { backup: 'done', manifests: 'done', images: 'done' },
      }),
    });
    await service.execute('op-1');
    const k3sCtl = calls.indexOf('k3s:ctl');
    expect(calls.indexOf(`declare:api:${TARGET}`)).toBeGreaterThan(
      calls.indexOf('k3s:w1'),
    );
    expect(calls.indexOf(`declare:api:${TARGET}`)).toBeLessThan(k3sCtl);
    expect(declaredImages.pin).toHaveBeenCalledWith(`api:${TARGET}`, {
      images: expect.arrayContaining(['api:1.0.0']),
    });
  });

  it('refuses to restart the control when the API image cannot be declared', async () => {
    const { service, calls, row } = build({
      meta: metadata({
        apiMoves: true,
        statuses: { backup: 'done', manifests: 'done', images: 'done' },
      }),
      pinFails: true,
    });
    await service.execute('op-1');
    expect(calls).not.toContain('k3s:ctl');
    expect(row().status).toBe(OperationStatus.FAILED);
    expect(row().metadata.failedPhase).toBe('k3s');
    expect(row().metadata.error).toMatch(/could not be read back/);
  });

  it('writes the addresses the control serves on its master before K3s restarts it, and only there', async () => {
    const { service, calls, addresses } = build({
      meta: metadata({
        statuses: { backup: 'done', manifests: 'done', images: 'done' },
      }),
    });
    await service.execute('op-1');
    expect(addresses.pin).toHaveBeenCalledTimes(1);
    expect(addresses.pin).toHaveBeenCalledWith('ctl');
    expect(calls.indexOf('addresses:ctl')).toBeGreaterThan(
      calls.indexOf('k3s:w1'),
    );
    expect(calls.indexOf('addresses:ctl')).toBeLessThan(
      calls.indexOf('k3s:ctl'),
    );
  });

  it('refuses to restart the control when its addresses cannot be written on the master', async () => {
    const { service, calls, row } = build({
      meta: metadata({
        statuses: { backup: 'done', manifests: 'done', images: 'done' },
      }),
      addressesFail: true,
    });
    await service.execute('op-1');
    expect(calls).not.toContain('k3s:ctl');
    expect(row().status).toBe(OperationStatus.FAILED);
    expect(row().metadata.failedPhase).toBe('k3s');
    expect(row().metadata.error).toMatch(
      /installed with: 12-flui-web-config\.yaml: the lock is held/,
    );
  });

  it('stops before restarting the control on changed component manifests, and names the CLI commands that replace them', async () => {
    const { service, calls, row } = build({
      meta: metadata({
        apiMoves: true,
        statuses: { backup: 'done', manifests: 'done', images: 'done' },
      }),
      pinLeftAlone: true,
    });
    await service.execute('op-1');
    expect(calls).toContain(`declare:web:${TARGET}`);
    expect(calls).not.toContain('k3s:ctl');
    const meta = row().metadata;
    expect(row().status).toBe(OperationStatus.FAILED);
    expect(meta.failedPhase).toBe('k3s');
    expect(meta.replaceable).toEqual(['09-flui-api.yaml', '10-flui-web.yaml']);
    expect(meta.guidance).toContain(
      'flui env refresh-manifests --only 09-flui-api.yaml --only 10-flui-web.yaml --overwrite-modified',
    );
    expect(meta.guidance).toContain('Then resume the update.');
    expect(meta.guidance).not.toMatch(/Ready again/);
  });

  it('checks the API the cluster runs and the one the master declares, not this process', async () => {
    const done = {
      backup: 'done',
      manifests: 'done',
      images: 'done',
      k3s: 'done',
    } as const;
    const expire = (s: PlatformUpgradeExecutorService) => {
      s.now = (() => {
        let t = Date.now();
        return () => (t += 60 * 60_000);
      })();
    };
    const old = build({
      meta: metadata({ apiMoves: true, statuses: done }),
      apiRunning: 'api:1.0.0',
    });
    expire(old.service);
    await old.service.execute('op-1');
    expect(old.row().metadata.failedPhase).toBe('verify');
    expect(old.row().metadata.error).toMatch(/API/);

    const stale = build({
      meta: metadata({ apiMoves: true, statuses: done }),
      declaredStale: true,
    });
    expire(stale.service);
    await stale.service.execute('op-1');
    expect(stale.row().metadata.error).toMatch(/declare/i);

    const good = build({
      meta: metadata({
        apiMoves: true,
        statuses: { backup: 'done', manifests: 'done', images: 'done' },
      }),
    });
    await good.service.execute('op-1');
    expect(good.row().status).toBe(OperationStatus.COMPLETED);
  });

  it('takes a fresh backup when the one recorded ended without completing', async () => {
    const meta = metadata();
    meta.phases[0].backupJobId = 'job-old';
    const { service, backupJobsService, row } = build({
      meta,
      backupJobs: { 'job-old': BackupJobStatus.FAILED },
    });
    await service.execute('op-1');
    expect(backupJobsService.createOnDemand).toHaveBeenCalledTimes(1);
    expect(row().metadata.phases[0].backupJobId).toBe('job-1');
    expect(row().status).toBe(OperationStatus.COMPLETED);
  });

  it('runs the backup as the owner of the policy when nobody is recorded on the update', async () => {
    const owned = build({ userId: null });
    await owned.service.execute('op-1');
    expect(owned.calls[0]).toBe('backup:22222222-2222-4222-8222-222222222222');

    const orphan = build({ userId: null, policyOwner: null });
    await orphan.service.execute('op-1');
    expect(orphan.row().status).toBe(OperationStatus.FAILED);
    expect(orphan.row().metadata.error).toMatch(/nobody to run/i);
  });

  it('gives K3s a deadline from every cluster, step and node the plan names', async () => {
    const meta = metadata({
      statuses: { backup: 'done', manifests: 'done', images: 'done' },
    });
    meta.phases[3].clusters = meta.phases[3].clusters?.map((c) => ({
      ...c,
      stepCount: 2,
      nodeCount: 4,
    }));
    const { service, row, k3s } = build({ meta });
    let seen: { startedAt?: string; deadlineAt?: string } = {};
    const run = k3s.run.getMockImplementation() as (
      ...args: [string, string]
    ) => Promise<{ status: string }>;
    k3s.run.mockImplementationOnce((...args: [string, string]) => {
      seen = { ...row().metadata.phases[3] };
      return run(...args);
    });
    await service.execute('op-1');
    const budget =
      Date.parse(seen.deadlineAt as string) -
      Date.parse(seen.startedAt as string);
    const perCluster = 10 * 60_000 + 2 * (10 * 60_000 + 20 * 60_000 * 4);
    expect(budget).toBe(2 * perCluster);
  });
});
