jest.mock('@kubernetes/client-node', () => ({ CoreV1Api: class {} }));

import { CertificateStackService } from './certificate-stack.service';
import { STACK_EXIT_MARKER } from '../utils/certificate-stack.util';

const D = (c: string) => `sha256:${c.repeat(64)}`;
const MODULE = [
  `-e 's#quay.io/jetstack/cert-manager-controller:v1.21.3#&@${D('a')}#'`,
  `HETZNER_WEBHOOK_IMAGE="\${HETZNER_WEBHOOK_IMAGE:-docker.io/hetzner/cert-manager-webhook-hetzner:v0.9.1@${D('e')}}"`,
].join('\n');
const TARGET = {
  'cert-manager': `quay.io/jetstack/cert-manager-controller:v1.21.3@${D('a')}`,
  'cert-manager-webhook-hetzner': `docker.io/hetzner/cert-manager-webhook-hetzner:v0.9.1@${D('e')}`,
};
const OLD = {
  'cert-manager': 'quay.io/jetstack/cert-manager-controller:v1.17.1',
  'cert-manager-webhook-hetzner':
    'docker.io/hetzner/cert-manager-webhook-hetzner:v0.6.7',
};

interface Setup {
  module?: string | null;
  helpers?: string | null;
  after?: Record<string, string>;
  logs?: string;
  jobFails?: boolean;
}

function build(setup: Setup = {}) {
  let images: Record<string, string> = { ...OLD };
  const applied: any[] = [];
  const deleted: string[] = [];
  const kubernetes = {
    getResource: jest.fn((_kc: string, kind: string, name: string) => {
      if (kind === 'Job') {
        if (setup.jobFails) return Promise.resolve({ status: { failed: 1 } });
        images = setup.after ?? { ...TARGET };
        return Promise.resolve({ status: { succeeded: 1 } });
      }
      const image = images[name];
      return Promise.resolve(
        image
          ? {
              spec: {
                replicas: 1,
                template: { spec: { containers: [{ image }] } },
              },
              status: { availableReplicas: 1, updatedReplicas: 1 },
            }
          : null,
      );
    }),
    applyManifest: jest.fn((_kc: string, manifest: string) => {
      applied.push(JSON.parse(manifest));
      return Promise.resolve([]);
    }),
    deleteResource: jest.fn((_kc: string, kind: string, name: string) => {
      deleted.push(`${kind}/${name}`);
      return Promise.resolve();
    }),
    makeKubeConfig: jest.fn(() => ({
      makeApiClient: () => ({
        listNamespacedPod: () =>
          Promise.resolve({ items: [{ metadata: { name: 'pod-1' } }] }),
      }),
    })),
    getPodLogs: jest.fn(() =>
      Promise.resolve(setup.logs ?? `LOG done\n${STACK_EXIT_MARKER} 0\n`),
    ),
  };
  const masters = {
    masterAccess: jest.fn().mockResolvedValue({
      kubeconfig: 'kc',
      node: 'master-1',
    }),
  };
  const files: Record<string, string | null> = {
    'modules/cert-manager.sh':
      setup.module === undefined ? MODULE : setup.module,
    'modules/verified-download.sh':
      setup.helpers === undefined ? 'helpers' : setup.helpers,
  };
  const bootstrap = {
    text: jest.fn((_ref: string, path: string) => Promise.resolve(files[path])),
  };
  const manifestMaster = {
    jobNamespace: jest.fn().mockResolvedValue('flui-local-storage'),
  };
  const service = new CertificateStackService(
    kubernetes as never,
    masters as never,
    bootstrap as never,
    manifestMaster as never,
  );
  service.sleep = () => Promise.resolve();
  return { service, applied, deleted, kubernetes, bootstrap };
}

describe('CertificateStackService', () => {
  it('plans what moves from the module of the release ref', async () => {
    const { service, bootstrap } = build();
    const plan = await service.plan('ctl', 'ref-99');
    expect(bootstrap.text).toHaveBeenCalledWith(
      'ref-99',
      'modules/cert-manager.sh',
    );
    expect(plan.supported).toBe(true);
    expect(plan.changes.map((c) => c.deployment)).toEqual([
      'cert-manager',
      'cert-manager-webhook-hetzner',
    ]);
  });

  it('is not supported by a release whose bootstrap has no module', async () => {
    const { service } = build({ module: null });
    expect(await service.plan('ctl', 'old-ref')).toEqual({
      supported: false,
      changes: [],
    });
  });

  it('runs the module on the master, checks what moved and removes the job', async () => {
    const { service, applied, deleted } = build();
    const moved = await service.run('ctl', 'ref-99');

    expect(moved.map((c) => c.deployment)).toEqual([
      'cert-manager',
      'cert-manager-webhook-hetzner',
    ]);
    const [config, job] = applied;
    expect(config.kind).toBe('ConfigMap');
    expect(config.data['2-cert-manager.sh']).toBe(MODULE);
    expect(config.data['1-verified-download.sh']).toBe('helpers');
    expect(job.kind).toBe('Job');
    expect(job.metadata.namespace).toBe('flui-local-storage');
    expect(job.spec.template.spec.nodeSelector).toEqual({
      'kubernetes.io/hostname': 'master-1',
    });
    expect(deleted).toEqual([
      `Job/${job.metadata.name}`,
      `ConfigMap/${job.metadata.name}`,
    ]);
  });

  it('does not start a job on a cluster already in line', async () => {
    const { service, applied } = build();
    await service.run('ctl', 'ref-99');
    applied.length = 0;
    expect(await service.run('ctl', 'ref-99')).toEqual([]);
    expect(applied).toEqual([]);
  });

  it('fails with the last lines of the module when it stops with an error', async () => {
    const { service, deleted } = build({
      logs: `LOG a\nWARNING: cert-manager-webhook-hetzner installation failed\n${STACK_EXIT_MARKER} 1\n`,
      after: { ...OLD },
    });
    await expect(service.run('ctl', 'ref-99')).rejects.toThrow(
      'The cert-manager module stopped with status 1: LOG a · WARNING: cert-manager-webhook-hetzner installation failed',
    );
    expect(deleted).toHaveLength(2);
  });

  it('fails when the module says it finished but a part did not move', async () => {
    const { service } = build({
      after: {
        'cert-manager': TARGET['cert-manager'],
        'cert-manager-webhook-hetzner': OLD['cert-manager-webhook-hetzner'],
      },
    });
    await expect(service.run('ctl', 'ref-99')).rejects.toThrow(
      'these did not move: Hetzner DNS webhook v0.6.7 → v0.9.1',
    );
  });

  it('fails with what the job printed when the job itself fails', async () => {
    const { service, deleted } = build({
      jobFails: true,
      logs: 'nsenter: cannot open /proc/1/ns/mnt\n',
    });
    await expect(service.run('ctl', 'ref-99')).rejects.toThrow(
      'The job on the master failed: nsenter: cannot open /proc/1/ns/mnt',
    );
    expect(deleted).toHaveLength(2);
  });

  it('runs nothing for a release whose bootstrap has no module', async () => {
    const { service, applied } = build({ module: null });
    expect(await service.run('ctl', 'old-ref')).toBeNull();
    expect(applied).toEqual([]);
  });

  it('refuses to run without the helpers the module needs', async () => {
    const { service, applied } = build({ helpers: null });
    await expect(service.run('ctl', 'ref-99')).rejects.toThrow(
      'The bootstrap at ref-99 has no modules/verified-download.sh.',
    );
    expect(applied).toEqual([]);
  });
});
