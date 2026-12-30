jest.mock('@kubernetes/client-node', () => ({}));

import { DnsKeyController } from '../../dns/controllers/dns-key.controller';
import { HetznerObjectStorageConnectionController } from '../implementations/hetzner/object-storage/hetzner-object-storage-connection.controller';
import { ScalewayObjectStorageConnectionController } from '../implementations/scaleway/object-storage/scaleway-object-storage-connection.controller';

const user = (extra: Record<string, unknown> = {}) => ({
  user: { userId: 'u-1', roles: {}, ...extra } as never,
});

/** `cluster:read` over the installation, or only where a grant names it. */
const policy = (over: 'installation' | 'project') => ({
  resolveAccess: async () => ({
    isAdmin: false,
    globalPermissions: new Set(over === 'installation' ? ['cluster:read'] : []),
  }),
});

function askedFor(controller: string, over: 'installation' | 'project') {
  const status = jest.fn(async (..._args: unknown[]) => ({}));
  const service = { status, loadCreds: async () => null } as never;
  const engine = policy(over) as never;
  return {
    seesNames: () => status.mock.calls[0].at(-1),
    ask: (req: ReturnType<typeof user>): Promise<unknown> => {
      if (controller === 'dns') {
        return new DnsKeyController(service, engine).status(
          'hetzner' as never,
          req,
        );
      }
      return controller === 'scaleway'
        ? new ScalewayObjectStorageConnectionController(service, engine).status(
            req,
          )
        : new HetznerObjectStorageConnectionController(service, engine).status(
            req,
          );
    },
  };
}

describe.each(['scaleway', 'hetzner', 'dns'])(
  'the status of a key (%s)',
  (controller) => {
    it('names things only to somebody who reads the whole installation', async () => {
      const everywhere = askedFor(controller, 'installation');
      await everywhere.ask(user());
      expect(everywhere.seesNames()).toBe(true);

      const oneProject = askedFor(controller, 'project');
      await oneProject.ask(user());
      expect(oneProject.seesNames()).toBe(false);
    });

    it.each([
      ['limited to a project', { projectIds: ['p-1'] }],
      ['that may not read clusters', { scopes: ['mcp:catalog:read'] }],
    ])('does not name them to a key %s', async (_what, limits) => {
      const h = askedFor(controller, 'installation');
      await h.ask(user(limits));
      expect(h.seesNames()).toBe(false);
    });
  },
);
