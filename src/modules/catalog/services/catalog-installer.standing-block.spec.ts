jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jose', () => ({}));

import { MemoryRepository } from '../../sandbox/testing/memory-repository';
import { codeOf } from '../../stacks/testing/stack-world';
import { instanceComponentExists } from '../../stacks/stack-errors';
import { CatalogInstallEntity } from '../entities/catalog-install.entity';
import { CatalogAppType } from '../enums/catalog-app-type.enum';
import { CatalogInstallStatus as Status } from '../enums/catalog-install-status.enum';
import { CatalogInstallRepository } from '../repositories/catalog-install.repository';
import { CatalogInstallerService } from './catalog-installer.service';

const PLACE = { stackInstanceId: 'i1', componentName: 'web-db' };

/** The installer over installs in memory, with the rule the database keeps: one per place. */
function world(opts: { removalEnds?: boolean } = {}) {
  const table = new MemoryRepository<CatalogInstallEntity>();
  const installs = new CatalogInstallRepository(table as never);
  jest.spyOn(installs, 'create').mockImplementation(async (row) => {
    const taken = table.rows.some(
      (r) =>
        !r.deletedAt &&
        row.stackInstanceId &&
        r.stackInstanceId === row.stackInstanceId &&
        r.componentName === row.componentName,
    );
    if (taken) throw instanceComponentExists(row.componentName!);
    return table.save(table.create({ deletedAt: null, ...row } as never));
  });
  const apps: Array<{
    install: string;
    status: string;
    lastDeployedAt?: Date;
  }> = [];
  const definitions = ['postgresql', 'valkey', 'voice'].map((slug) => ({
    id: `def-${slug}`,
    slug,
    name: slug,
    appType: CatalogAppType.BUILDING_BLOCK,
    manifest: {
      spec: {
        type: CatalogAppType.BUILDING_BLOCK,
        ...(slug === 'voice' && { udpPorts: [{ name: 'rtc', port: 10001 }] }),
      },
    },
  }));
  const service = new CatalogInstallerService(
    { add: async () => {} } as never,
    {
      findActiveBySlug: async (slug: string) =>
        definitions.find((d) => d.slug === slug),
      findById: async (id: string) => definitions.find((d) => d.id === id),
    } as never,
    installs,
    {
      create: (op: object) => op,
      save: async (op: object) => ({ id: 'op', ...op }),
      findOne: async ({ where }: { where: object }) => where,
    } as never,
    {
      findByCatalogInstall: async (id: string) =>
        apps.filter((a) => a.install === id),
      findByIdsLite: async () => [],
    } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {
      placementFor: async () => ({
        project: { id: 'p1' },
        namespace: 'i-shop-k3x9q2',
        instance: { id: 'i1', code: 'k3x9q2' },
      }),
    } as never,
  );
  Object.assign(service, { removalWait: { timeoutMs: 400, pollMs: 1 } });
  const uninstall = jest
    .spyOn(service, 'uninstall')
    .mockImplementation(async (id) => {
      const row = table.rows.find((r) => r.id === id)!;
      row.status = Status.UNINSTALLING;
      if (opts.removalEnds ?? true) {
        setTimeout(() => {
          Object.assign(row, {
            status: Status.UNINSTALLED,
            deletedAt: new Date(),
          });
        }, 5);
      }
      return { install: row, operation: null as never };
    });
  const install = (slug = 'postgresql', into: object | string | null = PLACE) =>
    service.installBuildingBlock(slug, 'c1', 'u1', undefined, into as never);
  return { table, apps, uninstall, install };
}

describe('a block asked again for the same component of a temporary instance', () => {
  it.each([Status.PENDING, Status.INSTALLING, Status.RUNNING])(
    'is the one already there while that is %s',
    async (status) => {
      const { install, table, uninstall } = world();
      const first = await install();
      table.rows[0].status = status;
      const again = await install();
      expect(again.install.id).toBe(first.install.id);
      expect([first.reused, again.reused]).toEqual([false, true]);
      expect(table.rows).toHaveLength(1);
      expect(uninstall).not.toHaveBeenCalled();
    },
  );

  it('replaces one that never worked, once that is gone', async () => {
    const { install, table, uninstall, apps } = world();
    const first = await install();
    table.rows[0].status = Status.FAILED;
    apps.push({ install: first.install.id, status: 'failed' });
    const again = await install();
    expect(again.install.id).not.toBe(first.install.id);
    expect(again.install.slug).toBe(first.install.slug);
    expect(table.rows[0].deletedAt).toBeInstanceOf(Date);
    // What the failed one depended on is not taken with it.
    expect(uninstall).toHaveBeenCalledWith(first.install.id, 'u1', {
      services: [],
    });
  });

  it('replaces one that never worked with the block now asked for', async () => {
    const { install, table } = world();
    await install('valkey');
    table.rows[0].status = Status.FAILED;
    const { install: made } = await install('postgresql');
    expect(made.catalogAppDefinitionId).toBe('def-postgresql');
  });

  it.each([
    ['was released', { status: 'failed', lastDeployedAt: new Date() }],
    ['came up later', { status: 'running' }],
    ['was stopped', { status: 'stopped' }],
  ])('never removes one that %s, and says why', async (_what, app) => {
    const { install, table, uninstall, apps } = world();
    const first = await install();
    table.rows[0].status = Status.FAILED;
    apps.push({ install: first.install.id, ...app });
    expect(await codeOf(install())).toBe('STACK_INSTANCE_BLOCK_HAS_DATA');
    expect(uninstall).not.toHaveBeenCalled();
    expect(table.rows).toHaveLength(1);
  });

  it('is refused when it needs a UDP port, which a cluster has only once', async () => {
    const { install, table } = world();
    expect(await codeOf(install('voice'))).toBe('STACK_INSTANCE_UDP_PORTS');
    expect(table.rows).toHaveLength(0);
  });

  it('is refused while the place holds another block', async () => {
    const { install, table } = world();
    await install('valkey');
    table.rows[0].status = Status.RUNNING;
    expect(await codeOf(install('postgresql'))).toBe(
      'STACK_INSTANCE_COMPONENT_EXISTS',
    );
  });

  it('waits for a removal under way, and says so when it takes too long', async () => {
    const slow = world({ removalEnds: false });
    await slow.install();
    slow.table.rows[0].status = Status.FAILED;
    expect(await codeOf(slow.install())).toBe('STACK_INSTANCE_BLOCK_LEAVING');
    expect(await codeOf(slow.install())).toBe('STACK_INSTANCE_BLOCK_LEAVING');
    expect(slow.uninstall).toHaveBeenCalledTimes(1);
    slow.table.rows[0].deletedAt = new Date();
    expect((await slow.install()).reused).toBe(false);
  });

  it('leaves the other instances and the permanent spaces to themselves', async () => {
    const { install, table } = world();
    await install('postgresql', 'p1');
    await install('postgresql', 'p1');
    await install();
    await install('postgresql', { ...PLACE, stackInstanceId: 'i2' });
    expect(new Set(table.rows.map((r) => r.id)).size).toBe(4);
  });
});
