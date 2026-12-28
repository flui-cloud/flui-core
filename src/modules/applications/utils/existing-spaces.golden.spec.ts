jest.mock('@kubernetes/client-node', () => ({}));

import { ApplicationEntity } from '../entities/application.entity';
import { ApplicationManifestGeneratorService } from '../services/application-manifest-generator.service';
import { WorkloadNamespaceService } from '../services/workload-namespace.service';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import { EgressPolicyService } from '../../infrastructure/egress/egress-policy.service';
import { buildSandboxQuotaManifests } from '../../sandbox/constants/sandbox-quota.manifest';
import { buildSandboxNetworkPolicy } from '../../sandbox/constants/sandbox-network-policy.manifest';
import { withGuestRuntime } from './guest-runtime';

/**
 * What a guest area and a permanent application are given, byte for byte. The
 * snapshot was taken before temporary instances shared any of this code: it
 * changes only when a change to those two is meant.
 */
describe('the spaces that existed before temporary instances', () => {
  const generator = new ApplicationManifestGeneratorService({
    encrypt: (v: string) => v,
    decrypt: (v: string) => v,
  } as unknown as EncryptionService);
  const app = {
    id: '11111111-1111-4111-8111-111111111111',
    slug: 'web',
    name: 'web',
    k8sNamespace: 'p-team',
    clusterId: 'c1',
    replicas: 2,
    port: 8080,
    sourceConfig: { imageRef: 'nginx:1' },
    resources: { cpu: { limit: '1' }, memory: { limit: '512Mi' } },
    env: [
      { name: 'PLAIN', value: '1' },
      { name: 'HIDDEN', value: 'x', secret: true },
    ],
  };
  const shapes: Record<string, object> = {
    plain: app,
    'with a UDP port and volumes': {
      ...app,
      replicas: 1,
      udpPorts: [{ name: 'game', port: 10001 }],
      volumes: [{ name: 'data', mountPath: '/data', size: '1Gi' }],
      securityContext: { fsGroup: 1000, runAsUser: 1000 },
    },
    'as a StatefulSet with companions': {
      ...app,
      workloadKind: 'StatefulSet',
      persistenceScope: 'dedicated',
      volumes: [{ name: 'data', mountPath: '/data', size: '1Gi' }],
      companions: { sidecars: [{ name: 'shipper', image: 'shipper:1' }] },
      securityContext: { hardened: true },
    },
  };

  describe.each(Object.keys(shapes))('an application %s', (shape) => {
    it.each([
      ['permanent', 'elsewhere'],
      ['of a guest', 'c1'],
    ])('%s', (_who, sandboxCluster) => {
      const rendered = withGuestRuntime(
        shapes[shape] as ApplicationEntity,
        sandboxCluster,
      );
      expect(
        [
          ...generator.generateForDockerImage(rendered),
          generator.generateCronJob(rendered, {
            name: 'web-nightly',
            displayName: 'nightly',
            schedule: '0 3 * * *',
            command: 'true',
          }),
        ]
          .map((m) => m.yaml)
          .join('\n---\n'),
      ).toMatchSnapshot();
    });
  });

  it('the limits and the fence of a guest area', () => {
    expect(buildSandboxQuotaManifests('p-guest')).toMatchSnapshot();
    expect(buildSandboxNetworkPolicy('p-guest')).toMatchSnapshot();
    expect(
      buildSandboxNetworkPolicy('p-guest', {
        ingressNamespace: 'ingress',
        ingressSourceCidrs: ['10.42.0.0/31', '10.0.0.0/16'],
      }),
    ).toMatchSnapshot();
  });

  describe.each([
    ['open', null],
    ['limited to ports', { ports: [{ port: 443, protocol: 'TCP' }] }],
    ['closed', { ports: [] }],
  ])('with the way out %s', (_name, egressPolicy) => {
    const written = async (labels: Record<string, string>) => {
      const calls: unknown[] = [];
      const record =
        (name: string) =>
        async (_kc: string, ...args: unknown[]) => {
          calls.push([name, ...args]);
        };
      const k8s = {
        ensureNamespaceExists: record('ensureNamespaceExists'),
        applyManifest: record('applyManifest'),
        deleteResource: record('deleteResource'),
        mergePatchObject: record('mergePatchObject'),
        listNodeAddresses: async () => ['203.0.113.10', '10.0.0.2'],
        getResource: async () => ({ metadata: { labels } }),
      };
      const cluster = {
        id: 'c1',
        egressPolicy,
        masterIpAddress: '203.0.113.20',
        nodes: [{ ipAddress: '203.0.113.21' }],
      };
      const egress = new EgressPolicyService(
        { findOne: async () => cluster } as never,
        {} as never,
        k8s as never,
        {} as never,
      );
      await new WorkloadNamespaceService(
        k8s as never,
        egress,
        {} as never,
      ).ensure('kc', 'p-space', { 'flui.cloud/tier': 'user' }, 'c1');
      return calls;
    };

    it('a deploy into a project space', async () => {
      expect(await written({ 'flui.cloud/tier': 'user' })).toMatchSnapshot();
    });

    it('a deploy into a guest area', async () => {
      expect(await written({ 'flui.cloud/sandbox': 'true' })).toMatchSnapshot();
    });
  });
});
