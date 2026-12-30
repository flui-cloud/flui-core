jest.mock('@kubernetes/client-node', () => ({}));

import { CatalogInstallerService } from './catalog-installer.service';

it('answers with the removal it started, not with the install that came before', async () => {
  const service: CatalogInstallerService = Object.assign(
    Object.create(CatalogInstallerService.prototype),
    {
      installRepo: {
        findById: async () => ({
          id: 'install-1',
          displayName: 'Shop',
          status: 'running',
          operationId: 'the-old-install',
        }),
        beginUninstall: async () => true,
      },
      operationRepo: {
        create: (row: object) => row,
        save: async (row: object) => ({ ...row, id: 'the-removal' }),
        update: jest.fn(),
      },
      blockUsage: { dependenciesOf: async (): Promise<string[]> => [] },
      installQueue: { add: jest.fn() },
    },
  );

  const { install } = await service.uninstall('install-1');
  expect(install.operationId).toBe('the-removal');
  expect(install.status).toBe('UNINSTALLING');
});
