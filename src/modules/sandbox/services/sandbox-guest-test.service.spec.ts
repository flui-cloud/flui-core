import { NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import {
  GUEST_KEY_GROUPS,
  SandboxGuestTestService,
  guestTestRouteEnabled,
} from './sandbox-guest-test.service';
import { SandboxGuestTestController } from '../sandbox-guest-test.controller';
import { UserEntity } from '../../auth/entities/user.entity';
import { SandboxTrialEntity } from '../entities/sandbox-trial.entity';
import { isPlaceholderEmail } from '../../auth/utils/placeholder-email.util';

describe('the test route that makes a demo guest who deploys', () => {
  const ENV = {
    ZITADEL_SERVICE_ACCOUNT_PAT: 'pat',
    OIDC_ISSUER: 'https://auth.example.test',
  };
  let saved: NodeJS.ProcessEnv;
  beforeEach(() => {
    saved = { ...process.env };
    Object.assign(process.env, ENV);
  });
  afterEach(() => {
    process.env = saved;
  });

  const build = (opts: { enrols?: boolean; trial?: boolean } = {}) => {
    const users: Array<Record<string, unknown>> = [];
    const trialUpdates: Array<[unknown, unknown]> = [];
    const manager = {
      getRepository: (entity: unknown) => {
        if (entity === UserEntity) {
          return {
            create: (r: Record<string, unknown>) => r,
            save: async (r: Record<string, unknown>) => {
              users.push(r);
              return { ...r, id: 'u-guest' };
            },
          };
        }
        if (entity === SandboxTrialEntity) {
          return {
            update: async (where: unknown, set: unknown) => {
              trialUpdates.push([where, set]);
              return { affected: opts.trial === false ? 0 : 1 };
            },
          };
        }
        throw new Error('unexpected repository');
      },
    };
    const oidc = {
      createHumanUser: jest.fn(async () => ({ id: 'idp-9' })),
      deleteUser: jest.fn(async () => undefined),
    };
    const apiKeys = {
      generateApiKey: jest.fn(async () => ({ plaintext: 'flui_guest' })),
    };
    const dataSource = {
      transaction: async (work: (m: unknown) => Promise<unknown>) =>
        work(manager),
    };
    const enrolment = {
      enrol: jest.fn(async () => opts.enrols !== false),
    };
    const service = new SandboxGuestTestService(
      oidc as never,
      apiKeys as never,
      dataSource as never,
      enrolment as never,
    );
    return { service, oidc, apiKeys, enrolment, users, trialUpdates, manager };
  };

  it('is off unless switched on', () => {
    expect(guestTestRouteEnabled({})).toBe(false);
    expect(guestTestRouteEnabled({ SANDBOX_GUEST_TEST_ROUTE: '1' })).toBe(
      false,
    );
    expect(guestTestRouteEnabled({ SANDBOX_GUEST_TEST_ROUTE: 'true' })).toBe(
      true,
    );
  });

  it('answers 404 while switched off, and makes nobody', async () => {
    delete process.env.SANDBOX_GUEST_TEST_ROUTE;
    const { service, oidc } = build();
    await expect(
      new SandboxGuestTestController(service).create({
        user: { userId: 'owner' },
      } as never),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(oidc.createHumanUser).not.toHaveBeenCalled();
  });

  it('makes a guest the way a first sign-in does, invited by the caller, with a password and a key', async () => {
    process.env.SANDBOX_GUEST_TEST_ROUTE = 'true';
    const { service, oidc, apiKeys, enrolment, users, trialUpdates, manager } =
      build();

    const created = await new SandboxGuestTestController(service).create({
      user: { userId: 'owner' },
    } as never);

    const [, , params] = oidc.createHumanUser.mock.calls[0] as unknown as [
      string,
      string,
      {
        userName: string;
        email: string;
        initialPassword: string;
        passwordChangeRequired: boolean;
      },
    ];
    expect(params.userName).toMatch(/^guest-test-[0-9a-f]{8}$/);
    expect(params.email).toBe(`${params.userName}@guests.invalid`);
    expect(isPlaceholderEmail(params.email)).toBe(false);
    expect(params.passwordChangeRequired).toBe(false);

    expect(users).toEqual([
      expect.objectContaining({
        kind: 'person',
        oidcSub: 'idp-9',
        isAdmin: false,
        email: params.email,
      }),
    ]);
    expect(enrolment.enrol).toHaveBeenCalledWith(
      { userId: 'u-guest', email: params.email, hasProviderRoles: false },
      manager,
    );
    expect(trialUpdates).toEqual([
      [
        { userId: 'u-guest' },
        { invitedAt: expect.any(Date), invitedBy: 'owner' },
      ],
    ]);

    const scopes = (apiKeys.generateApiKey.mock.calls[0] as unknown[])[3];
    expect(scopes).toEqual(expect.arrayContaining(['mcp:app:write']));
    expect(created).toEqual({
      userId: 'u-guest',
      idpUserId: 'idp-9',
      username: params.userName,
      email: params.email,
      password: params.initialPassword,
      apiKey: 'flui_guest',
      groups: GUEST_KEY_GROUPS,
      invited: true,
    });
  });

  it('says so when there is no trial to mark invited', async () => {
    const { service } = build({ trial: false });
    await expect(service.create(null)).resolves.toMatchObject({
      invited: false,
    });
  });

  it('removes the identity-provider account when the demo enrols nobody', async () => {
    const { service, oidc, apiKeys } = build({ enrols: false });
    await expect(service.create(null)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(oidc.deleteUser).toHaveBeenCalledWith(
      'pat',
      'auth.example.test',
      'idp-9',
    );
    expect(apiKeys.generateApiKey).not.toHaveBeenCalled();
  });

  it('makes nobody without a service account for the identity provider', async () => {
    delete process.env.ZITADEL_SERVICE_ACCOUNT_PAT;
    const { service, oidc } = build();
    await expect(service.create(null)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(oidc.createHumanUser).not.toHaveBeenCalled();
  });
});
