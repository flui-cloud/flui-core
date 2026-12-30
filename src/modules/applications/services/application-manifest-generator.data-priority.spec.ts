import { load } from 'js-yaml';
import { ApplicationManifestGeneratorService } from './application-manifest-generator.service';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import { ApplicationEntity } from '../entities/application.entity';
import { APP_DATA_PRIORITY_CLASS } from '../utils/app-data-priority';

describe('the eviction rank of an application', () => {
  const generator = new ApplicationManifestGeneratorService({
    encrypt: (v: string) => v,
    decrypt: (v: string) => v,
  } as unknown as EncryptionService);
  const app = {
    id: 'a',
    slug: 'db',
    name: 'db',
    k8sNamespace: 'shop',
    clusterId: 'c',
    replicas: 1,
    port: 5432,
    sourceConfig: { imageRef: 'postgres:17' },
  };
  const volume = {
    name: 'data',
    mountPath: '/var/lib/postgresql/data',
    size: '1Gi',
  };
  const priorityOf = (a: object, kind: string) => {
    const workload = generator
      .generateForDockerImage(a as unknown as ApplicationEntity)
      .find((m) => m.kind === kind)!;
    return (
      load(workload.yaml) as {
        spec: { template: { spec: { priorityClassName?: string } } };
      }
    ).spec.template.spec.priorityClassName;
  };

  it('ranks a component that keeps its data on a volume above the processes that can move', () => {
    expect(priorityOf({ ...app, volumes: [volume] }, 'Deployment')).toBe(
      APP_DATA_PRIORITY_CLASS,
    );
    expect(
      priorityOf(
        { ...app, volumes: [volume], workloadKind: 'StatefulSet' },
        'StatefulSet',
      ),
    ).toBe(APP_DATA_PRIORITY_CLASS);
  });

  it('leaves the database of a temporary instance at the default rank, below those that stay', () => {
    for (const kind of ['Deployment', 'StatefulSet']) {
      expect(
        priorityOf(
          {
            ...app,
            volumes: [volume],
            workloadKind: kind,
            stackInstanceId: 'i1',
          },
          kind,
        ),
      ).toBeUndefined();
    }
  });

  it('leaves a component without volumes at the default rank', () => {
    expect(priorityOf(app, 'Deployment')).toBeUndefined();
  });
});
