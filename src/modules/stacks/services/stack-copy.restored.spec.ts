jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { CatalogInstallEntity } from '../../catalog/entities/catalog-install.entity';
import { CopyRowsService } from '../executor/copy-rows.service';
import { STACK_ID, copyWorld } from '../testing/stack-copy-world';

/** The stack with only the database of its Umami, as a restore of its backup leaves it. */
function restored() {
  const w = copyWorld();
  const [umami] = w.tables.installs;
  umami.restored = {
    job: 'restore-1',
    loaded: true,
    component: 'db',
    volumeSize: '40Gi',
  };
  const web = w.tables.apps.indexOf(w.umamiApp);
  w.tables.apps.splice(web, 1);
  return { w, umami };
}
const componentsOf = (manifest: any) =>
  manifest.spec.components.map((c: any) => c.name);

describe('a copy of a stack with a database restored from a backup', () => {
  it('takes it for the one database it is, not for the application it comes from', async () => {
    const { w, umami } = restored();
    const snapshot = await w.service.photograph(STACK_ID);
    const taken = snapshot.installs.find((i) => i.id === umami.id)!;

    expect(componentsOf(taken.definition.manifest)).toEqual(['db']);
    expect((taken.definition.manifest as any).spec.postInstall).toBeUndefined();
    // Not the restore: nothing is laid down again in the copy.
    expect(taken.restored).toEqual({ component: 'db', volumeSize: '40Gi' });
    expect(umami.definition.manifest).toHaveProperty(
      'spec.components.length',
      2,
    );
  });

  it('says so on the install it makes', async () => {
    const { w, umami } = restored();
    const snapshot = await w.service.photograph(STACK_ID);
    const made: CatalogInstallEntity[] = [];
    const definitionId = umami.catalogAppDefinitionId;
    const manager = {
      find: async () => w.tables.installs.map((i) => i.definition),
      save: async (entity: unknown, rows: CatalogInstallEntity[]) => {
        if (entity === CatalogInstallEntity) made.push(...rows);
      },
    };
    const rows = new CopyRowsService(
      {
        transaction: (work: (m: unknown) => unknown) => work(manager),
      } as never,
      {} as never,
    );
    const copyOf = (id: string) => ({
      id: `copy-${id}`,
      sourceInstallId: id,
      definitionId,
    });
    await rows.save(
      snapshot,
      {
        installs: w.tables.installs.map((i) => copyOf(i.id)),
        components: [],
      } as never,
      { clusterId: 'c2', projectId: 'p1' } as never,
      { stackInstanceId: 'i1', userId: 'ann' },
      async () => undefined,
    );
    expect(made.map((i) => i.restored ?? null)).toEqual([
      { component: 'db', volumeSize: '40Gi' },
      null,
    ]);
  });
});
