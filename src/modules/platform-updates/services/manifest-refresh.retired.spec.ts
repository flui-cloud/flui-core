jest.mock('@kubernetes/client-node', () => ({}));

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ManifestRefreshService } from './manifest-refresh.service';
import { HeldFile } from './manifest-master.service';
import { ReleaseFile } from './bootstrap-files.service';
import { finishManifests } from './late-manifests';
import { sha256 } from '../utils/manifest-eligibility.util';

const LABELS =
  '{ flui.cloud/owner-kind: platform, flui.cloud/owner-id: flui-core }';
const LOCAL_STORAGE = `
apiVersion: storage.k8s.io/v1
kind: StorageClass
metadata: { name: flui-local, labels: ${LABELS} }
`;
const STORE = `
apiVersion: v1
kind: PersistentVolumeClaim
metadata: { name: vmsingle-data, namespace: flui-control, labels: ${LABELS} }
spec: { storageClassName: flui-local }
---
apiVersion: apps/v1
kind: Deployment
metadata: { name: vmsingle, namespace: flui-control, labels: ${LABELS} }
spec:
  template:
    spec:
      containers: [{ name: vmsingle, image: 'metrics:2' }]
      volumes: [{ name: data, persistentVolumeClaim: { claimName: vmsingle-data } }]
`;
const RELEASE_FILES: Record<string, string> = {
  '01a-flui-local-storage.yaml': LOCAL_STORAGE,
  '05-vmsingle.yaml': STORE,
};

function setup(options: {
  held: string[];
  release?: Record<string, string>;
  indexed?: boolean;
  kind?: 'control' | 'workload';
  runningImages?: Map<string, string>;
  removeFails?: boolean;
}) {
  const steps: string[] = [];
  const held = new Map<string, HeldFile>(
    options.held.map((name) => [
      name,
      {
        sha: sha256(`what ${name} held`),
        carriesSecret: false,
        withheld: true,
        declaresProvenance: true,
      },
    ]),
  );
  const shipped = options.release ?? RELEASE_FILES;
  const files = new Map<string, ReleaseFile>(
    Object.entries(shipped).map(([name, template]) => [
      name,
      { name, set: 'control', template },
    ]),
  );
  const kube = {
    deleteResource: jest.fn(async (_kc: string, kind: string, name: string) => {
      steps.push(`delete ${kind}/${name}`);
    }),
    secretExists: jest.fn(async () => true),
  };
  const master = {
    remove: jest.fn(
      async (
        _kc: string,
        _node: string,
        _plan: string,
        gone: Array<{ name: string; sha: string }>,
      ) => {
        if (options.removeFails) throw new Error('the master is busy');
        for (const { name } of gone) {
          steps.push(`remove ${name}`);
          held.delete(name);
        }
        return gone.map((f) => f.name);
      },
    ),
    write: jest.fn(
      async (
        _kc: string,
        _n: string,
        _p: string,
        wrote: { name: string }[],
      ) => {
        steps.push(...wrote.map((f) => `write ${f.name}`));
        return wrote.map((f) => f.name);
      },
    ),
  };
  const service = new ManifestRefreshService(
    kube as never,
    master as never,
    {} as never,
    {
      secrets: async () => new Map(),
      releaseFiles: async (ref: string) => ({
        ref,
        indexed: options.indexed ?? true,
        declared: new Set(files.keys()),
        files,
      }),
    } as never,
    {
      masterAccess: async () => ({
        kubeconfig: 'kc',
        node: 'master-0',
        cluster: { id: 'c-1' },
        kind: options.kind ?? 'control',
      }),
      readProven: async () => ({
        files: held,
        mayHoldSecret: new Set(held.keys()),
      }),
      valuesFor: async () => ({ values: {}, transforms: {}, digest: 'd' }),
      runningImages: async () => options.runningImages ?? new Map(),
    } as never,
    {
      discoverSystemApps: async (id: string) => {
        steps.push(`discover ${id}`);
      },
    } as never,
  );
  const actions = async (only?: string[]) =>
    Object.fromEntries(
      (await service.plan({ only })).entries.map((e) => [e.name, e.action]),
    );
  return { service, kube, master, steps, actions };
}

const GRAFANA = ['07-grafana-datasources.yaml', '08-grafana.yaml'];

describe('files a release retired', () => {
  it('takes off what they created, then the files, and has nothing left to do', async () => {
    const { service, steps, actions } = setup({
      held: [...GRAFANA, 'mine.yaml'],
      release: {},
    });
    expect(await actions()).toEqual({
      '07-grafana-datasources.yaml': 'remove',
      '08-grafana.yaml': 'remove',
      'mine.yaml': 'skip',
    });

    const { planId } = await service.plan({});
    const result = await service.apply({ planId });

    expect(steps).toEqual([
      'delete ConfigMap/grafana-config',
      'delete Deployment/grafana',
      'delete Service/grafana',
      'delete Secret/grafana-admin',
      'remove 07-grafana-datasources.yaml',
      'remove 08-grafana.yaml',
      'discover c-1',
    ]);
    expect(result).toMatchObject({ wrote: [], removed: GRAFANA });
    expect(result.backupPath).toContain(planId);

    expect(await actions()).toEqual({ 'mine.yaml': 'skip' });
  });

  it('finds the files again when a run stopped before removing them', async () => {
    const { service, actions } = setup({
      held: GRAFANA,
      release: {},
      removeFails: true,
    });
    const { planId } = await service.plan({});
    await expect(service.apply({ planId })).rejects.toThrow('busy');
    expect(await actions()).toEqual({
      '07-grafana-datasources.yaml': 'remove',
      '08-grafana.yaml': 'remove',
    });
  });

  it.each([
    ['the release still ships them', { release: { [GRAFANA[1]]: STORE } }],
    ['the release does not say what it ships', { indexed: false }],
    ['the cluster is not the control one', { kind: 'workload' as const }],
  ])('leaves them when %s', async (_when, options) => {
    const { actions } = setup({ held: [GRAFANA[1]], release: {}, ...options });
    expect((await actions())[GRAFANA[1]]).not.toBe('remove');
  });
});

describe('the metrics store moving to a volume', () => {
  const vmsingle = '05-vmsingle.yaml';

  it('is replaced with a new image while it keeps nothing, and refused once it does', async () => {
    const held = ['01a-flui-local-storage.yaml', vmsingle];
    expect((await setup({ held }).actions())[vmsingle]).toBe('replace');
    const onData = setup({
      held,
      runningImages: new Map([['Deployment/vmsingle/vmsingle', 'metrics:1']]),
    });
    expect((await onData.actions())[vmsingle]).toBe('skip');
  });

  it('waits for the storage class of the file that defines it', async () => {
    const { actions } = setup({ held: [vmsingle] });
    expect(await actions([vmsingle])).toEqual({ [vmsingle]: 'skip' });
    expect((await actions())[vmsingle]).toBe('replace');

    const present = setup({ held: ['01a-flui-local-storage.yaml', vmsingle] });
    expect(await present.actions([vmsingle])).toEqual({
      [vmsingle]: 'replace',
    });
  });
});

describe('finishing what the replaced API left', () => {
  const logger = () => ({ log: jest.fn(), warn: jest.fn() });
  const wait = { timeoutMs: 0, settleMs: 0 };

  it('touches only the files it names', async () => {
    const { service, steps } = setup({
      held: [...GRAFANA, 'mine.yaml'],
      release: { '09-other.yaml': LOCAL_STORAGE },
    });
    const log = logger();
    await finishManifests(service, 'ref', wait, log as never);
    expect(steps.filter((s) => s.startsWith('remove'))).toEqual(
      GRAFANA.map((f) => `remove ${f}`),
    );
    expect(steps.some((s) => s.startsWith('write'))).toBe(false);
    expect(log.warn).not.toHaveBeenCalled();

    steps.length = 0;
    await finishManifests(service, 'ref', wait, log as never);
    expect(steps).toEqual([]);
  });

  it('never fails the update', async () => {
    const { service } = setup({
      held: GRAFANA,
      release: {},
      removeFails: true,
    });
    const log = logger();
    await finishManifests(service, 'ref', wait, log as never);
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining('the master is busy'),
    );
  });
});

const INDEX = join(
  __dirname,
  '../../../../../bootstrap-scripts/manifests/control/INDEX',
);
(existsSync(INDEX) ? it : it.skip)('the release no longer ships them', () => {
  expect(readFileSync(INDEX, 'utf8')).not.toMatch(/grafana/);
});
