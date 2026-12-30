import { load } from 'js-yaml';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import { ApplicationEntity } from '../entities/application.entity';
import { ApplicationManifestGeneratorService } from './application-manifest-generator.service';

interface Workload {
  metadata: { labels: Record<string, string> };
  spec: {
    selector: { matchLabels: Record<string, string> };
    template: { metadata: { labels: Record<string, string> } };
  };
}

describe('the labels Flui finds an application by', () => {
  const generator = new ApplicationManifestGeneratorService({
    encrypt: (v: string) => v,
    decrypt: (v: string) => v,
  } as unknown as EncryptionService);

  const workloadOf = (over: Record<string, unknown>) => {
    const { yaml } = generator
      .generateForDockerImage({
        id: 'app-1',
        slug: 'web',
        name: 'web',
        kind: 'APPLICATION',
        k8sNamespace: 'team-blue',
        replicas: 1,
        sourceConfig: { imageRef: 'nginx:1' },
        ...over,
      } as unknown as ApplicationEntity)
      .find((m) => m.kind === 'Deployment' || m.kind === 'StatefulSet')!;
    return { yaml, doc: load(yaml) as Workload };
  };

  const FORGED = {
    app: 'other',
    'app.kubernetes.io/name': 'other',
    'app.kubernetes.io/managed-by': 'someone',
    'app.kubernetes.io/instance': 'other',
    'flui-app-id': 'app-2',
    'flui.cloud/app-kind': 'BUILDING_BLOCK',
    team: 'core',
  };

  it.each(['Deployment', 'StatefulSet'])(
    'are the application’s own on a %s, whatever an older version stored',
    (workloadKind) => {
      const { doc } = workloadOf({
        workloadKind,
        labels: FORGED,
        volumes: [{ name: 'data', mountPath: '/data' }],
      });
      for (const { labels } of [doc.metadata, doc.spec.template.metadata]) {
        expect(labels).toEqual({
          app: 'web',
          'app.kubernetes.io/name': 'web',
          'app.kubernetes.io/managed-by': 'flui-cloud',
          'app.kubernetes.io/instance': 'web',
          'flui-app-id': 'app-1',
          'flui.cloud/app-kind': 'APPLICATION',
          team: 'core',
        });
        expect(labels).toMatchObject(doc.spec.selector.matchLabels);
      }
    },
  );

  it('writes the caller’s own labels after them, as it always has', () => {
    const { yaml } = workloadOf({
      labels: { team: 'core', 'flui.cloud/catalog-install': 'i1' },
    });
    const order = ['flui.cloud/app-kind', 'team', 'flui.cloud/catalog-install'];
    const at = order.map((key) => yaml.indexOf(`"${key}"`));
    expect(at[0]).toBeGreaterThan(0);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });

  it('leaves out what network rules and removals go by, on the application and on its schedules', () => {
    const theirs = {
      team: 'core',
      'flui.cloud/db-engine': 'postgres',
      'flui.cloud/catalog-install': 'i1',
    };
    const app = {
      kind: 'APPLICATION',
      volumes: [{ name: 'data', mountPath: '/data' }],
      configFiles: [{ path: '/etc/a', content: 'x' }],
      env: [{ name: 'KEY', value: 'v', secret: true }],
      port: 80,
    };
    const forged = {
      ...theirs,
      'flui.cloud/clone-data': 'the id of a copy',
      'flui.cloud/instance-data': 'run',
      'flui.cloud/pooler-of': 'app-2',
    };
    const all = (labels: object) => {
      const given = {
        ...app,
        id: 'app-1',
        slug: 'web',
        name: 'web',
        k8sNamespace: 'team-blue',
        replicas: 1,
        sourceConfig: { imageRef: 'nginx:1' },
        labels,
      } as unknown as ApplicationEntity;
      return [
        ...generator.generateForDockerImage(given),
        generator.generateCronJob(given, {
          name: 'web-nightly',
          displayName: 'nightly',
          schedule: '0 3 * * *',
          command: 'true',
        }),
      ].map((m) => m.yaml);
    };
    expect(all(forged)).toEqual(all(theirs));
    expect(all(theirs).join()).toContain('"flui.cloud/db-engine": "postgres"');
  });
});
