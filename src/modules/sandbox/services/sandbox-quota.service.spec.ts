jest.mock('../../infrastructure/shared/services/kubernetes.service', () => ({
  KubernetesService: class {},
}));

import {
  SANDBOX_QUOTA_FINGERPRINT,
  sandboxQuotaFingerprint,
} from '../constants/sandbox-quota.manifest';
import { loadSandboxConfig } from '../sandbox.config';
import { SandboxQuotaService } from './sandbox-quota.service';

const build = (opts: {
  annotations: Record<string, Record<string, string> | null>;
  enabled?: boolean;
  unreachable?: string;
}) => {
  const config = loadSandboxConfig({
    SANDBOX_ENABLED: opts.enabled === false ? 'false' : 'true',
    SANDBOX_QUOTA_MEMORY_REQUEST: '1Gi',
  });
  const applied: string[] = [];
  const k8s = {
    applyManifest: jest.fn(async (_kc: string, manifest: string) => {
      const ns = /namespace: (\S+)/.exec(manifest)?.[1] ?? '';
      if (ns === opts.unreachable) throw new Error('timeout');
      applied.push(ns);
    }),
    getKubeClient: () => ({
      coreApi: {
        readNamespacedResourceQuota: async ({
          namespace,
        }: {
          namespace: string;
        }) => {
          const annotations = opts.annotations[namespace];
          if (annotations === undefined) throw new Error('not found');
          return { metadata: { annotations: annotations ?? undefined } };
        },
      },
    }),
  };
  const tenants = {
    find: jest.fn(async () =>
      Object.keys(opts.annotations).map((namespace, i) => ({
        id: `t${i}`,
        clusterId: 'c1',
        namespace,
      })),
    ),
  };
  const clusters = {
    findOne: jest.fn(async () => ({ id: 'c1', kubeconfigEncrypted: 'sealed' })),
  };
  const encryption = { decrypt: () => 'kubeconfig' };
  const service = new SandboxQuotaService(
    k8s as never,
    config,
    tenants as never,
    clusters as never,
    encryption as never,
  );
  return { service, applied, config, k8s };
};

describe('SandboxQuotaService.reconcile', () => {
  it('brings only the areas applied with other values to the current settings', async () => {
    const current = sandboxQuotaFingerprint(
      loadSandboxConfig({
        SANDBOX_ENABLED: 'true',
        SANDBOX_QUOTA_MEMORY_REQUEST: '1Gi',
      }).quota,
    );
    const { service, applied } = build({
      annotations: {
        'p-area-new': { [SANDBOX_QUOTA_FINGERPRINT]: current },
        'p-area-old': { [SANDBOX_QUOTA_FINGERPRINT]: 'other' },
        'p-area-unmarked': null,
      },
    });
    await expect(service.reconcile()).resolves.toEqual({
      checked: 3,
      reapplied: 2,
      failed: 0,
    });
    expect(applied).toEqual(['p-area-old', 'p-area-unmarked']);
  });

  it('applies the quota again where it is missing, and counts an area it cannot reach', async () => {
    const { service, applied } = build({
      annotations: { 'p-area-gone': undefined as never, 'p-area-far': null },
      unreachable: 'p-area-far',
    });
    await expect(service.reconcile()).resolves.toEqual({
      checked: 2,
      reapplied: 1,
      failed: 1,
    });
    expect(applied).toEqual(['p-area-gone']);
  });

  it('does nothing at start when the demo is off', () => {
    const { service, k8s } = build({ annotations: {}, enabled: false });
    service.onApplicationBootstrap();
    expect(k8s.applyManifest).not.toHaveBeenCalled();
  });
});
