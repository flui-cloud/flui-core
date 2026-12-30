import { load } from 'js-yaml';
import { ApplicationEntity } from '../entities/application.entity';
import { ApplicationManifestGeneratorService } from '../services/application-manifest-generator.service';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import { FENCE_WAIT_NAME } from './fence-wait';
import { withGuestRuntime } from './guest-runtime';
import {
  InstanceRuntime,
  runtimeRulesOf,
  withInstanceRuntime,
} from './runtime-rules';

type Pod = {
  automountServiceAccountToken?: boolean;
  securityContext?: Record<string, unknown>;
  initContainers?: Array<Record<string, any>>;
  containers: Array<Record<string, any>>;
};

describe('how a workload of a temporary instance runs', () => {
  const generator = new ApplicationManifestGeneratorService({
    encrypt: (v: string) => v,
    decrypt: (v: string) => v,
  } as unknown as EncryptionService);
  const app = {
    id: 'a',
    slug: 'web-abc123',
    name: 'web',
    k8sNamespace: 'i-shop-abc123',
    clusterId: 'c1',
    stackInstanceId: 'inst-a',
    componentName: 'web',
    replicas: 1,
    port: 8080,
    udpPorts: [{ name: 'game', port: 10001 }],
    sourceConfig: { imageRef: 'nginx:1' },
    companions: {
      initContainers: [{ name: 'restore', image: 'restore:1' }],
      sidecars: [{ name: 'shipper', image: 'shipper:1' }],
    },
  } as unknown as ApplicationEntity;
  const deployment = (a: ApplicationEntity) =>
    (
      load(
        generator
          .generateForDockerImage(a)
          .find((m) => m.kind === 'Deployment')!.yaml,
      ) as {
        spec: {
          strategy?: object;
          template: {
            metadata: { annotations: Record<string, string> };
            spec: Pod;
          };
        };
      }
    ).spec;
  const trusted: InstanceRuntime = { untrusted: false };

  it.each<[string, ApplicationEntity]>([
    ['handed its runtime', withInstanceRuntime(app, trusted)],
    ['rendered by a path that knows nothing of instances', app],
    [
      'that says otherwise about itself',
      { ...app, securityContext: { runAsUser: 0 } } as ApplicationEntity,
    ],
  ])('is confined when %s', (_how, rendered) => {
    const pod = deployment(rendered).template.spec;
    expect(pod.automountServiceAccountToken).toBe(false);
    expect(pod.securityContext).toMatchObject({
      seccompProfile: { type: 'RuntimeDefault' },
    });
    const [main, companion] = pod.containers;
    expect(main.securityContext).toEqual({
      allowPrivilegeEscalation: false,
      capabilities: { drop: ['NET_RAW'] },
    });
    expect(companion.securityContext).toEqual({
      allowPrivilegeEscalation: false,
    });
    expect(main.ports).toEqual([{ containerPort: 8080, protocol: 'TCP' }]);
  });

  it('waits for the rules of its space before anything of its own, in a job too', () => {
    expect(
      deployment(app).template.spec.initContainers!.map((c) => c.name),
    ).toEqual([FENCE_WAIT_NAME, 'restore']);
    const cron = load(
      generator.generateCronJob(app, {
        name: 'web-nightly',
        displayName: 'nightly',
        schedule: '0 3 * * *',
        command: 'true',
      }).yaml,
    ) as { spec: { jobTemplate: { spec: { template: { spec: Pod } } } } };
    const pod = cron.spec.jobTemplate.spec.template.spec;
    expect(pod.initContainers!.map((c) => c.name)).toEqual([FENCE_WAIT_NAME]);
    expect(pod.automountServiceAccountToken).toBe(false);
  });

  it('gives its connection pooler the same wait, and a permanent one none', () => {
    const pooler = (a: ApplicationEntity) =>
      (
        load(
          generator.generatePooler(a).find((m) => m.kind === 'Deployment')!
            .yaml,
        ) as { spec: { template: { spec: Pod } } }
      ).spec.template.spec.initContainers?.map((c) => c.name);
    const database = {
      ...app,
      pooler: {
        enabled: true,
        mode: 'transaction',
        upstream: { mode: 'selector' },
        image: 'pgbouncer:1',
        authPasswordEnc: 'a',
        adminPasswordEnc: 'b',
      },
      env: [{ name: 'POSTGRES_DB', value: 'shop' }],
    } as unknown as ApplicationEntity;
    expect(pooler(database)).toEqual([FENCE_WAIT_NAME]);
    expect(
      pooler({ ...database, stackInstanceId: null } as ApplicationEntity),
    ).toBeUndefined();
  });

  it('always stops before the next version starts', () => {
    const recreate = { type: 'Recreate', rollingUpdate: null };
    expect(deployment(app).strategy).toEqual(recreate);
    expect(deployment(withInstanceRuntime(app, trusted)).strategy).toEqual(
      recreate,
    );
  });

  it('has no ceiling on what it sends, unless its code is not trusted', () => {
    const bandwidth = (runtime: InstanceRuntime) =>
      deployment(withInstanceRuntime(app, runtime)).template.metadata
        .annotations['kubernetes.io/egress-bandwidth'];
    expect(bandwidth(trusted)).toBeUndefined();
    expect(bandwidth({ untrusted: true })).toBe('20M');
  });

  it('gives a permanent application none of these rules, whatever it says about itself', () => {
    const permanent = {
      ...app,
      stackInstanceId: null,
      securityContext: { instance: { untrusted: true } },
    } as ApplicationEntity;
    expect(runtimeRulesOf(permanent)).toEqual({
      confined: false,
      confinedCompanions: false,
      waitsForFence: false,
      hostPorts: true,
      stopFirst: false,
      egressBandwidth: null,
    });
    expect(withInstanceRuntime(permanent, trusted)).toBe(permanent);
  });

  it('leaves a guest what it had', () => {
    const guest = { ...app, stackInstanceId: null } as ApplicationEntity;
    expect(runtimeRulesOf(withGuestRuntime(guest, 'c1'))).toEqual({
      confined: true,
      confinedCompanions: false,
      waitsForFence: false,
      hostPorts: false,
      stopFirst: true,
      egressBandwidth: '20M',
    });
  });
});
