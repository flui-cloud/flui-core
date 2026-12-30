jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { secretReferenceProblems } from '../../applications/utils/secret-reference.policy';
import type { CompanionsSpec } from '../../applications/services/application-manifest-generator.service';
import type {
  CatalogCompanions,
  CatalogComponent,
} from '../interfaces/catalog-manifest.interface';
import { CatalogManifestLoaderService } from '../services/catalog-manifest-loader.service';
import { CatalogSchemaValidatorService } from '../services/catalog-schema-validator.service';
import { CatalogInstallProcessor } from './catalog-install.processor';

const SEED_DIR = join(__dirname, '..', 'seed');
const FILES = readdirSync(SEED_DIR).filter((f) => f.endsWith('.flui.yaml'));
const loader = new CatalogManifestLoaderService(
  new CatalogSchemaValidatorService(),
);

type Deployable = Pick<CatalogComponent, 'engine' | 'volumes' | 'image'> & {
  companions?: CatalogCompanions;
};

const processor = CatalogInstallProcessor.prototype as unknown as {
  resolveCompanions: (
    declared: CatalogCompanions | undefined,
    install: unknown,
  ) => CompanionsSpec | undefined;
  continuousBackupCompanions: (
    engine: string | undefined,
    volumes: Deployable['volumes'],
    server: unknown,
    trialArea: boolean,
  ) => CompanionsSpec | undefined;
};

function deployablesOf(file: string): Deployable[] {
  const { spec } = loader.load(
    readFileSync(join(SEED_DIR, file), 'utf8'),
  ).manifest;
  return (
    (spec as { components?: Deployable[] }).components ?? [spec as Deployable]
  );
}

const companionsOf = (d: Deployable) =>
  processor.resolveCompanions(d.companions, {}) ??
  processor.continuousBackupCompanions(d.engine, d.volumes, d.image, false);

describe('the Secrets a catalog companion reads', () => {
  const previous = process.env.MARIADB_SHIPPER_IMAGE;
  beforeAll(() => {
    process.env.MARIADB_SHIPPER_IMAGE = 'ghcr.io/flui-cloud/mariadb-shipper:11';
  });
  afterAll(() => {
    if (previous === undefined) delete process.env.MARIADB_SHIPPER_IMAGE;
    else process.env.MARIADB_SHIPPER_IMAGE = previous;
  });

  it.each(FILES)('%s installs without a refusal', (file) => {
    for (const deployable of deployablesOf(file)) {
      const app = {
        slug: 'store-x1y2',
        userId: 'u1',
        projectId: 'p1',
        k8sNamespace: 'apps',
        env: [],
        companions: companionsOf(deployable),
      };
      expect(secretReferenceProblems(app as never, [])).toEqual([]);
    }
  });

  it('covers a database that ships its log', () => {
    const [mariadb] = deployablesOf('mariadb.flui.yaml');
    expect(companionsOf(mariadb)?.volumes?.[0].secret?.secretName).toBe(
      '{{app.slug}}-binlog-shipper',
    );
  });
});
