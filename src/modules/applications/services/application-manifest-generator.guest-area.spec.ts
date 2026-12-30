import { load } from 'js-yaml';
import { ApplicationManifestGeneratorService } from './application-manifest-generator.service';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import { ApplicationEntity } from '../entities/application.entity';
import { withGuestRuntime } from '../utils/guest-runtime';
import { fitStackToArea } from '../utils/guest-area-fit';
import { DEFAULT_SANDBOX_QUOTA } from '../../sandbox/constants/sandbox-quota.manifest';

describe('an application in a guest area', () => {
  const generator = new ApplicationManifestGeneratorService({
    encrypt: (v: string) => v,
    decrypt: (v: string) => v,
  } as unknown as EncryptionService);
  const app = {
    id: 'a',
    slug: 'web',
    name: 'web',
    k8sNamespace: 'p-area-1',
    clusterId: 'guests',
    replicas: 1,
    port: 8080,
    sourceConfig: { imageRef: 'nginx:1' },
    resources: {},
    companions: {
      sidecars: [{ name: 'shipper', image: 'shipper:1' }],
    },
  } as unknown as ApplicationEntity;
  type Container = {
    name: string;
    resources: Record<string, Record<string, string>>;
  };
  const deploymentOf = (a: ApplicationEntity) =>
    load(
      generator.generateForDockerImage(a).find((m) => m.kind === 'Deployment')!
        .yaml,
    ) as {
      spec: {
        strategy?: { type: string };
        template: { spec: { containers: Container[] } };
      };
    };

  it('replaces its pod instead of rolling, since the area’s quota would not admit a second one', () => {
    expect(deploymentOf(withGuestRuntime(app, 'guests')).spec.strategy).toEqual(
      { type: 'Recreate', rollingUpdate: null },
    );
    expect(deploymentOf(app).spec.strategy).toBeUndefined();
  });

  it('does so in a temporary instance too, which has a quota of its own', () => {
    const copy = Object.assign({}, app, { stackInstanceId: 'i1' });
    expect(deploymentOf(copy).spec.strategy?.type).toBe('Recreate');
  });

  it('runs every container with what the area gives it, the companions included', () => {
    const fitted = withGuestRuntime(
      fitStackToArea(app, [], DEFAULT_SANDBOX_QUOTA),
      'guests',
    );
    const resources = Object.fromEntries(
      deploymentOf(fitted).spec.template.spec.containers.map((c) => [
        c.name,
        c.resources,
      ]),
    );
    expect(resources).toEqual({
      web: {
        requests: { cpu: '10m', memory: '32Mi' },
        limits: { cpu: '250m', memory: '256Mi' },
      },
      shipper: {
        requests: { cpu: '10m', memory: '32Mi' },
        limits: { cpu: '250m', memory: '256Mi' },
      },
    });
  });
});
