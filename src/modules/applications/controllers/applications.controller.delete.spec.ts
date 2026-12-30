jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: jest.fn() }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('libsodium-wrappers', () => ({}));

import { ApplicationsController } from './applications.controller';
import { limitedTo } from '../utils/services-taken.util';

const db = {
  id: 's1',
  name: 'db',
  block: 'postgresql',
  catalogInstallId: 'i-db',
  bbApplicationId: 'pg',
  keptFor: [],
  unsure: [],
};

function build() {
  const deleteApplication = jest.fn(
    async (_id: string, _user: unknown, shown: { services?: string[] }) => ({
      id: 'op',
      status: 'PENDING',
      metadata: { attachedServices: limitedTo([db], shown.services) },
    }),
  );
  const controller = Object.create(ApplicationsController.prototype);
  Object.assign(controller, {
    logger: { log: () => {}, error: () => {} },
    applicationDeployService: {
      assertNotSplittingBundle: async () => undefined,
      deleteApplication,
    },
  });
  return {
    controller: controller as ApplicationsController,
    deleteApplication,
  };
}

describe('DELETE /applications/:id', () => {
  it.each([undefined, ''])(
    'leaves the databases when they are not named (%p), and lists them',
    async (services) => {
      const { controller, deleteApplication } = build();
      const out = await controller.delete('a1', undefined, services);
      expect(deleteApplication).toHaveBeenCalledWith('a1', undefined, {
        services: [],
      });
      expect(out.servicesRemoved).toEqual([]);
      expect(out.servicesKept).toEqual([
        {
          name: 'db',
          block: 'postgresql',
          reason: expect.stringContaining('stays'),
        },
      ]);
    },
  );

  it('removes the ones that are named', async () => {
    const { controller } = build();
    const out = await controller.delete('a1', undefined, 'i-db');
    expect(out.servicesRemoved).toEqual([{ name: 'db', block: 'postgresql' }]);
    expect(out.servicesKept).toEqual([]);
  });
});
