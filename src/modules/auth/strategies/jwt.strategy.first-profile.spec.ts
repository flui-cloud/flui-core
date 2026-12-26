jest.mock('jwks-rsa', () => ({ passportJwtSecret: jest.fn(() => jest.fn()) }));
jest.mock('../utils/oidc-audience.util', () => ({
  carriesFluiAudience: () => true,
}));

import { JwtStrategy } from './jwt.strategy';

type Person = { id: string; email: string; profileSyncedAt: Date | null };

const signIn = (person: Person, sync: (p: Person) => Promise<Person>) =>
  (
    JwtStrategy.prototype.validate as (payload: unknown) => Promise<unknown>
  ).call(
    {
      pickHighestRole: () => 'USER',
      resolveLocalUser: async () => person,
      userRepo: { update: async () => undefined },
      profileSync: { syncFromProvider: sync },
    },
    { sub: 'sub-1', aud: 'flui' },
  ) as Promise<{ email: string }>;

const fillsIn = async (p: Person) => {
  await new Promise((resolve) => setTimeout(resolve, 20));
  p.email = 'ada@example.org';
  return p;
};

describe('the name shown at the very first sign-in', () => {
  const placeholder = 'oidc-1@flui.invalid';

  it('is the real address, not the placeholder', async () => {
    const answer = await signIn(
      { id: 'u1', email: placeholder, profileSyncedAt: null },
      fillsIn,
    );
    expect(answer.email).toBe('ada@example.org');
  });

  it('does not make anybody wait afterwards', async () => {
    const answer = await signIn(
      { id: 'u1', email: placeholder, profileSyncedAt: new Date() },
      fillsIn,
    );
    expect(answer.email).toBe(placeholder);
  });

  it('lets the person in when the provider never answers', async () => {
    jest.useFakeTimers();
    const answer = signIn(
      { id: 'u1', email: placeholder, profileSyncedAt: null },
      () => new Promise(() => undefined),
    );
    await jest.advanceTimersByTimeAsync(3_000);
    jest.useRealTimers();
    expect((await answer).email).toBe(placeholder);
  });
});
