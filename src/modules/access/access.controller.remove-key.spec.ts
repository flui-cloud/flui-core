jest.mock('@kubernetes/client-node', () => ({}));

import { NotFoundException } from '@nestjs/common';
import { AccessController } from './access.controller';

function make(purpose: string | null, provider = 'scaleway') {
  const removed: string[] = [];
  const missing = () => {
    throw new NotFoundException('API token with ID t-1 not found');
  };
  const controller = new AccessController(
    {
      getApiToken: async () =>
        purpose ? { id: 't-1', provider, purpose } : missing(),
      removeApiToken: async (id: string) => {
        if (!purpose) missing();
        removed.push(id);
        return { success: true, message: 'API token removed successfully' };
      },
    } as never,
    {
      resolveAccess: async (principal: { userId: string }) => ({
        isAdmin: false,
        globalPermissions: new Set([
          'cluster:manage',
          ...(principal.userId === 'keeper' ? ['installation:keys'] : []),
        ]),
      }),
    } as never,
  );
  const remove = (user: Record<string, unknown>) =>
    controller.removeApiToken('t-1', { user } as never).then(
      (r) => r.message,
      (e: Error) => e.message,
    );
  return { removed, remove };
}

const KEEPER = { userId: 'keeper', roles: {} };
const OPERATOR = { userId: 'operator', roles: {} };

describe('removing a saved key by its id', () => {
  it('points a DNS key at the route that checks the zones first', async () => {
    const h = make('dns', 'hetzner');
    expect(await h.remove(KEEPER)).toContain(
      'DELETE /management/providers/hetzner/dns-key',
    );
    expect(h.removed).toEqual([]);
  });

  it.each([
    ['somebody without installation:keys', OPERATOR],
    ['a key limited to a project', { ...KEEPER, projectIds: ['p-1'] }],
  ])('refuses the storage key to %s', async (_who, user) => {
    const h = make('object_storage');
    expect(await h.remove(user)).toContain('installation:keys');
    expect(h.removed).toEqual([]);
  });

  it.each([
    ['scaleway', /new backup destinations.*account key/i],
    ['hetzner', /flui provider connect hetzner --for storage/],
  ])('says what follows for backups at %s', async (provider, said) => {
    const h = make('object_storage', provider);
    expect(await h.remove(KEEPER)).toMatch(said);
    expect(h.removed).toEqual(['t-1']);
  });

  it('removes any other key as before', async () => {
    const h = make('compute');
    expect(await h.remove(OPERATOR)).toBe('API token removed successfully');
    expect(h.removed).toEqual(['t-1']);
    expect(await make(null).remove(OPERATOR)).toBe(
      'API token with ID t-1 not found',
    );
  });
});
