jest.mock('@kubernetes/client-node', () => ({}));

import { CatalogController } from './catalog.controller';

const service = (name: string, over: Record<string, unknown> = {}) => ({
  name,
  block: 'postgresql',
  catalogInstallId: `install-${name}`,
  ...over,
});

const controllerWhoseUninstall = (operation: unknown) =>
  Object.assign(Object.create(CatalogController.prototype), {
    assertMayUninstall: async () => undefined,
    installer: {
      uninstall: async () => ({ install: { id: 'install-1' }, operation }),
    },
    catalogService: { resolveConnectedTarget: async () => null },
  }) as CatalogController;

describe('DELETE /catalog/installs/:id', () => {
  it('says which databases go and which stay, and why', async () => {
    const answer = await controllerWhoseUninstall({
      metadata: {
        attachedServices: [
          service('db'),
          service('shared', { keptFor: ['Shop'] }),
          service('late', { heldBack: true }),
        ],
      },
    }).uninstall('install-1', {} as never);

    expect(answer.id).toBe('install-1');
    expect(answer.servicesRemoved).toEqual([
      { name: 'db', block: 'postgresql' },
    ]);
    expect(answer.servicesKept).toEqual([
      expect.objectContaining({
        name: 'shared',
        reason: expect.stringContaining('Shop uses it too'),
      }),
      expect.objectContaining({
        name: 'late',
        reason: expect.stringContaining('not confirmed'),
      }),
    ]);
  });

  it('answers with nothing when no operation carries it', async () => {
    const answer = await controllerWhoseUninstall(null).uninstall(
      'install-1',
      {} as never,
    );
    expect(answer).toMatchObject({ servicesRemoved: [], servicesKept: [] });
  });
});
