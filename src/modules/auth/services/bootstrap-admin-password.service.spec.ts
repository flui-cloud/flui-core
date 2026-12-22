import * as bcrypt from 'bcrypt';
import { BootstrapAdminPasswordService } from './bootstrap-admin-password.service';

describe('BootstrapAdminPasswordService', () => {
  const env = { ...process.env };
  afterEach(() => {
    process.env = { ...env };
  });

  const make = (opts: {
    hash?: string | null;
    mustChange?: boolean | null | Error;
  }) => {
    const users = {
      findOne: jest.fn(async () =>
        opts.hash === undefined ? null : { passwordHash: opts.hash },
      ),
    };
    const oidc = {
      bootstrapAdminMustChangePassword: jest.fn(async () => {
        if (opts.mustChange instanceof Error) throw opts.mustChange;
        return opts.mustChange ?? null;
      }),
    };
    return new BootstrapAdminPasswordService(users as never, oidc as never);
  };

  it('reads from the identity provider whether a change is still required', async () => {
    process.env.AUTH_MODE = 'oidc';
    await expect(make({ mustChange: true }).state()).resolves.toEqual({
      state: 'initial',
    });
    await expect(make({ mustChange: false }).state()).resolves.toEqual({
      state: 'changed',
    });
  });

  it('says it cannot tell, and why, when the identity provider does not answer or has no such account', async () => {
    process.env.AUTH_MODE = 'oidc';
    await expect(
      make({ mustChange: new Error('ECONNREFUSED') }).state(),
    ).resolves.toMatchObject({ state: 'unknown', reason: expect.any(String) });
    await expect(make({ mustChange: null }).state()).resolves.toMatchObject({
      state: 'unknown',
    });
  });

  it('with local accounts, compares the stored password with the first one', async () => {
    process.env.AUTH_MODE = 'local';
    process.env.ADMIN_PASSWORD = 'first-password';
    const hash = await bcrypt.hash('first-password', 4);
    await expect(make({ hash }).state()).resolves.toEqual({ state: 'initial' });
    const other = await bcrypt.hash('changed-since', 4);
    await expect(make({ hash: other }).state()).resolves.toEqual({
      state: 'changed',
    });
    await expect(make({}).state()).resolves.toMatchObject({ state: 'unknown' });
  });
});
