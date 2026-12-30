import { mayReadOperation } from './operation-ownership.helper';

const everything = {
  resolveSectionAccess: async () => [{ key: 'infrastructure', level: 'full' }],
} as never;
const operation = { userId: 'someone' };
const admin = { userId: 'u', email: 'u@acme.com', roles: {}, isAdmin: true };

describe('the operations of others', () => {
  it.each([
    { temporaryInstancesOnly: true },
    { projectIds: ['p'] },
    { applicationIds: ['a'] },
  ])('are closed to a key limited by %j, whoever made it', async (limit) => {
    for (const isAdmin of [true, false]) {
      const key = { ...admin, isAdmin, ...limit } as never;
      expect(await mayReadOperation(everything, operation, key)).toBe(false);
      expect(await mayReadOperation(everything, { userId: 'u' }, key)).toBe(
        true,
      );
    }
  });

  it('stay open to an administrator and to who runs the infrastructure', async () => {
    for (const isAdmin of [true, false]) {
      expect(
        await mayReadOperation(everything, operation, {
          ...admin,
          isAdmin,
        } as never),
      ).toBe(true);
    }
  });
});
