import { CommandPrincipalService } from './command-principal.service';

const USER = '00000000-0000-4000-8000-000000000001';
const KEY = '00000000-0000-4000-8000-000000000002';

const resolve = (key: Record<string, unknown>) =>
  new CommandPrincipalService(
    {
      findOne: async () => ({ id: USER, email: 'a@b.c', isAdmin: true }),
    } as never,
    { findOne: async () => ({ id: KEY, userId: USER, ...key }) } as never,
  ).resolve({ kind: 'agent', userId: USER, keyId: KEY, roles: {} });

describe('who a command acts for', () => {
  it('keeps every limit the key has now, an administrator’s too', async () => {
    const limits = {
      scopes: ['mcp:app:write'],
      applicationIds: ['a'],
      projectIds: ['p'],
      temporaryInstancesOnly: true,
    };
    expect(await resolve(limits)).toMatchObject(limits);
  });

  it.each([
    ['revoked', { revoked: true }],
    ['of somebody else', { userId: 'other' }],
    ['past its date', { expiresAt: new Date(0) }],
    ['of a suspended Operator', { pausedAt: new Date() }],
  ])('is nobody with a key %s', async (_, key) => {
    await expect(resolve(key)).rejects.toMatchObject({ status: 403 });
  });
});
