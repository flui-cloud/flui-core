jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { CatalogInstallProcessor } from './catalog-install.processor';

/**
 * Nextcloud's database keeps its data in a volume named `db-data`. A shipper
 * that mounted a volume called `data` described a pod the cluster refuses, so
 * every Nextcloud installed with the shipper enabled would never start.
 */
describe('binlog shipper volume', () => {
  const companions = (
    volumes: Array<{ name: string; mountPath: string }>,
    server: object = { repository: 'library/mariadb', tag: '12.3-noble' },
    trialArea = false,
  ) =>
    (
      CatalogInstallProcessor.prototype as unknown as {
        continuousBackupCompanions: (
          engine: string,
          volumes: unknown,
          server: object,
          trialArea?: boolean,
        ) => any;
      }
    ).continuousBackupCompanions('mariadb', volumes, server, trialArea);

  const previous = process.env.MARIADB_SHIPPER_IMAGE;
  beforeAll(() => delete process.env.MARIADB_SHIPPER_IMAGE);
  afterAll(() => {
    if (previous === undefined) delete process.env.MARIADB_SHIPPER_IMAGE;
    else process.env.MARIADB_SHIPPER_IMAGE = previous;
  });
  const data = [{ name: 'data', mountPath: '/var/lib/mysql' }];

  it.each([
    ['11', /mariadb-shipper:11@sha256:/],
    ['12.3-noble', /mariadb-shipper:12\.3@sha256:/],
  ])('comes with every MariaDB %s, in the same version', (tag, image) => {
    const { initContainers, sidecars } = companions(data, {
      repository: 'library/mariadb',
      tag,
    });
    for (const container of [...initContainers, ...sidecars]) {
      expect(container.image).toMatch(image);
      expect(container.imagePullPolicy).toBe('IfNotPresent');
    }
  });

  it('is left out of a trial area, where nothing is backed up', () => {
    expect(companions(data, undefined, true)).toBeUndefined();
  });

  it("mounts the database's own data volume, whatever it is called", () => {
    const c = companions([{ name: 'db-data', mountPath: '/var/lib/mysql' }]);
    const mounted = [
      ...c.initContainers[0].mounts,
      ...c.sidecars[0].mounts,
    ].filter((m: any) => m.mountPath === '/var/lib/mysql');
    expect(mounted.map((m: any) => m.name)).toEqual(['db-data', 'db-data']);
  });

  it('attaches nothing when no volume holds the data directory', () => {
    expect(companions([{ name: 'cache', mountPath: '/tmp' }])).toBeUndefined();
  });
});
