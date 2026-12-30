import * as yaml from 'js-yaml';
import { ApplicationManifestGeneratorService } from './application-manifest-generator.service';

const generator = new ApplicationManifestGeneratorService({
  encrypt: (v: string) => v,
  decrypt: (v: string) => v,
} as never);

const NAMES = ['FLUI_MARIADB_S3_KEY', 'FLUI_MARIADB_CRYPT_PASSWORD'];

function podOf(restore: string, workloadKind: string, inheritAppEnv = true) {
  const manifests = generator.generateForDockerImage({
    id: 'app-1',
    slug: 'db',
    name: 'db',
    k8sNamespace: 'default',
    replicas: 1,
    workloadKind,
    volumes: [{ name: 'data', mountPath: '/var/lib/mysql', size: '1Gi' }],
    env: [
      { name: 'MARIADB_DATABASE', value: 'shop' },
      { name: 'MARIADB_ROOT_PASSWORD', value: 'own', secret: true },
      { name: 'FLUI_MARIADB_RESTORE', value: restore },
      ...NAMES.map((name) => ({ name, value: restore && 'k', secret: true })),
    ],
    companions: {
      initContainers: [{ name: 'restore', image: 'shipper:1', inheritAppEnv }],
    },
    sourceConfig: { imageRef: 'mariadb:11.8' },
  } as never);
  const read = (kind: string): any =>
    yaml.load(manifests.find((m) => m.kind === kind).yaml);
  const { containers, initContainers } = read(workloadKind).spec.template.spec;
  return {
    server: containers[0].env.map((e: { name: string }) => e.name) as string[],
    before: initContainers[0],
    secret: Object.keys(read('Secret').data),
  };
}

describe.each(['StatefulSet', 'Deployment'])(
  'the keys a MariaDB is restored with, in a %s',
  (kind) => {
    it('are given to what restores it, and never to the server', () => {
      const { server, before, secret } = podOf('1', kind);
      expect(server).toEqual([
        'MARIADB_DATABASE',
        'MARIADB_ROOT_PASSWORD',
        'FLUI_MARIADB_RESTORE',
      ]);
      expect(before.envFrom).toContainEqual({
        secretRef: { name: 'db-secret', optional: true },
      });
      expect(secret).toEqual(expect.arrayContaining(NAMES));
    });

    it('change nothing of one that is not being restored, or that restores by itself', () => {
      expect(podOf('', kind).server).toEqual(expect.arrayContaining(NAMES));
      expect(podOf('1', kind, false).server).toEqual(
        expect.arrayContaining(NAMES),
      );
    });
  },
);
