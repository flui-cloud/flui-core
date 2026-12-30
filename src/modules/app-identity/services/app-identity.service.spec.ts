jest.mock('@kubernetes/client-node', () => ({}));

import { ConflictException, NotFoundException } from '@nestjs/common';
import { AppIdentityService } from './app-identity.service';
import { IdentityPoolResolver } from './identity-pool.resolver';
import { IdentityPool } from '../zitadel/identity-pool';

const USER = { userId: 'u1', email: 'u1@example.com' } as never;

function build(
  options: {
    serverKey?: string | null;
    denied?: boolean;
    mail?: { state: string; reason: string | null };
  } = {},
) {
  const pool = {
    issuer: '',
    ensureProject: jest.fn(async () => 'p1'),
    createClient: jest.fn(async () => ({
      appId: 'a1',
      clientId: 'client-1',
      clientSecret: 'shh',
    })),
    deleteClient: jest.fn(async () => undefined),
    listUsers: jest.fn(async () => []),
    inviteUser: jest.fn(async () => ({ id: 'new-user' })),
    blockUser: jest.fn(async () => undefined),
    unblockUser: jest.fn(async () => undefined),
    exportUsers: jest.fn(async () => ({ orgs: [] })),
    resendInvite: jest.fn(async () => undefined),
    listEmailProviders: jest.fn(async () => []),
    addHttpEmailProvider: jest.fn(async () => ({ id: 'e1', signingKey: 'k' })),
    updateHttpEmailProvider: jest.fn(async () => ({ signingKey: null })),
    activateEmailProvider: jest.fn(async () => undefined),
  } satisfies IdentityPool;
  const mailState = options.mail ?? { state: 'active', reason: null };
  const mail = {
    mailState: jest.fn(async () => mailState),
    readyToSend: jest.fn(async () => mailState),
  };
  const made: Array<{ issuer: string; key: string }> = [];
  const server = {
    id: 'srv',
    slug: 'idp-zitadel',
    metadata: { composedComponent: 'zitadel' },
    env:
      options.serverKey === null
        ? []
        : [
            {
              name: 'FLUI_SYSTEM_KEY',
              value: `enc:${options.serverKey ?? 'KEY'}`,
              secret: true,
            },
          ],
  };
  const app = {
    id: 'app1',
    slug: 'shop',
    imageRef: 'img:1',
    env: [{ name: 'KEEP', value: 'x' }],
  };
  const stored: Record<string, unknown> = {};
  const links = {
    findOne: jest.fn(async () => stored.link ?? null),
    create: (v: object) => v,
    save: jest.fn(async (v: object) => {
      stored.link = v;
      return v;
    }),
    delete: jest.fn(async () => {
      delete stored.link;
    }),
  };
  const applications = {
    findById: jest.fn(async (id: string) => (id === 'app1' ? app : null)),
    findByCatalogInstall: jest.fn(async () => [server]),
    update: jest.fn(async () => undefined),
  };
  const endpoints = {
    listByApplicationId: jest.fn(async (id: string) => [
      { fqdn: id === 'srv' ? 'id.example.com' : 'shop.example.com' },
    ]),
  };
  const access = {
    assertCan: jest.fn(async () => {
      if (options.denied) throw new Error('forbidden');
    }),
  };
  const deploy = { deploy: jest.fn(async () => undefined) };
  const encryption = {
    decrypt: (v: string) => v.replace(/^enc:/, ''),
    encrypt: (v: string) => `enc:${v}`,
  };
  const clusters = {
    findOne: jest.fn(async (): Promise<object | null> => null),
  };
  const resolver = new IdentityPoolResolver(
    applications as never,
    endpoints as never,
    encryption as never,
    (issuer: string, key: string) => {
      made.push({ issuer, key });
      return pool;
    },
    clusters as never,
  );
  const service = new AppIdentityService(
    links as never,
    applications as never,
    endpoints as never,
    encryption as never,
    access as never,
    deploy as never,
    {
      createQueryBuilder: () => {
        const qb = {
          where: () => qb,
          andWhere: () => qb,
          getMany: async () => [
            {
              ...server,
              name: 'Company login',
              metadata: { ...server.metadata, catalogInstallId: 'inst-1' },
            },
            {
              id: 'old',
              slug: 'old-zitadel',
              name: 'Old',
              metadata: {
                composedComponent: 'zitadel',
                catalogInstallId: 'inst-2',
              },
              env: [],
            },
          ],
        };
        return qb;
      },
    } as never,
    resolver,
    mail as never,
  );
  return {
    service,
    pool,
    made,
    applications,
    deploy,
    links,
    access,
    mail,
    stored,
    clusters,
  };
}

describe('sign-in for the users of a customer’s apps', () => {
  it('lists the identity installs the caller can read, and which Flui can manage', async () => {
    const { service, access } = build();
    (access as { filterReadable?: jest.Mock }).filterReadable = jest.fn(
      async (_u: unknown, apps: unknown[]) => apps,
    );
    await expect(service.installs(USER)).resolves.toEqual([
      {
        identityInstallId: 'inst-1',
        applicationId: 'srv',
        name: 'Company login',
        issuer: 'https://id.example.com',
        managed: true,
        mail: { state: 'active', reason: null },
      },
      {
        identityInstallId: 'inst-2',
        applicationId: 'old',
        name: 'Old',
        issuer: 'https://shop.example.com',
        managed: false,
        mail: { state: 'active', reason: null },
      },
    ]);
  });

  it('says an invitation will be mailed when the install’s mail goes through Flui', async () => {
    const { service, pool, mail } = build();
    await expect(
      service.invite(USER, 'inst-1', {
        email: 'alice@example.com',
        givenName: 'Alice',
        familyName: 'Doe',
      }),
    ).resolves.toEqual({ id: 'new-user', mail: 'will_send' });
    expect(mail.readyToSend).toHaveBeenCalledWith('inst-1');
    expect(pool.inviteUser).toHaveBeenCalled();
  });

  it('still invites, but says nothing will be mailed and why, when the install’s mail is not set up', async () => {
    const { service, pool } = build({
      mail: { state: 'not_configured', reason: 'sender_not_ready' },
    });
    await expect(
      service.invite(USER, 'inst-1', {
        email: 'alice@example.com',
        givenName: 'Alice',
        familyName: 'Doe',
      }),
    ).resolves.toEqual({
      id: 'new-user',
      mail: 'not_configured',
      reason: 'sender_not_ready',
    });
    expect(pool.inviteUser).toHaveBeenCalled();
  });

  it('does not promise a mail from an install pointed at Flui but missing its sender', async () => {
    const { service } = build({
      mail: { state: 'attention', reason: 'no_sender' },
    });
    await expect(service.resendInvite(USER, 'inst-1', 'u-9')).resolves.toEqual({
      id: 'u-9',
      mail: 'not_configured',
      reason: 'no_sender',
    });
  });

  it('resends an invitation only for someone who may change the install, and never returns the code', async () => {
    const { service, pool, access } = build();
    await expect(service.resendInvite(USER, 'inst-1', 'u-9')).resolves.toEqual({
      id: 'u-9',
      mail: 'will_send',
    });
    expect(pool.resendInvite).toHaveBeenCalledWith('u-9');
    expect(access.assertCan).toHaveBeenCalledWith(
      USER,
      'app:write',
      expect.anything(),
    );
  });

  it('manages an identity install with the key only that install holds, at its own address', async () => {
    const { service, made } = build({ serverKey: 'PRIVATE' });
    await service.users(USER, 'inst-1');
    expect(made).toEqual([
      { issuer: 'https://id.example.com', key: 'PRIVATE' },
    ]);
  });

  it('keeps the people of a permanent install from a key limited to instances', async () => {
    const { service } = build();
    const key = { ...(USER as object), temporaryInstancesOnly: true };
    await expect(service.users(key as never, 'inst-1')).rejects.toMatchObject({
      response: { code: 'CREDENTIAL_INSTANCE_CEILING' },
    });
    await expect(service.users(USER, 'inst-1')).resolves.toBeDefined();
  });

  it('exports users only for someone who may change the install', async () => {
    const { service, access } = build();
    await expect(service.exportUsers(USER, 'inst-1')).resolves.toEqual({
      orgs: [],
    });
    expect(access.assertCan).toHaveBeenCalledWith(
      USER,
      'app:write',
      expect.anything(),
    );
  });

  it('refuses an install that predates the management key', async () => {
    const { service } = build({ serverKey: null });
    await expect(service.users(USER, 'inst-1')).rejects.toBeInstanceOf(
      ConflictException,
    );
  });

  it('refuses an install that is not an identity install', async () => {
    const { service, applications } = build();
    applications.findByCatalogInstall.mockResolvedValueOnce([]);
    await expect(service.users(USER, 'x')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('asks the caller’s permission on the identity install before touching it', async () => {
    const { service, made } = build({ denied: true });
    await expect(
      service.invite(USER, 'inst-1', {
        email: 'a@example.com',
        givenName: 'A',
        familyName: 'B',
      }),
    ).rejects.toThrow('forbidden');
    expect(made).toHaveLength(0);
  });

  it('hands the application only the issuer, client id and an encrypted secret, then redeploys it', async () => {
    const { service, pool, applications, deploy } = build();
    const link = await service.connect(USER, 'app1', {
      identityInstallId: 'inst-1',
      redirectPaths: ['/auth/callback'],
    });
    expect(pool.createClient).toHaveBeenCalledWith('p1', {
      name: 'shop',
      redirectUris: ['https://shop.example.com/auth/callback'],
      postLogoutRedirectUris: ['https://shop.example.com/'],
    });
    const env = (applications.update.mock.calls[0] as unknown[])[1] as {
      env: Array<{
        name: string;
        value: string;
        secret?: boolean;
        source?: string;
      }>;
    };
    expect(env.env).toEqual([
      { name: 'KEEP', value: 'x' },
      { name: 'OIDC_ISSUER', value: 'https://id.example.com', source: 'link' },
      { name: 'OIDC_CLIENT_ID', value: 'client-1', source: 'link' },
      {
        name: 'OIDC_CLIENT_SECRET',
        value: 'enc:shh',
        secret: true,
        source: 'link',
      },
    ]);
    expect(deploy.deploy).toHaveBeenCalledWith(
      'app1',
      { useCurrentImage: true },
      'u1',
    );
    expect(link.clientId).toBe('client-1');
    expect(JSON.stringify(link)).not.toContain('shh');
  });

  it('takes the variable names the application reads', async () => {
    const { service, applications } = build();
    await service.connect(USER, 'app1', {
      identityInstallId: 'inst-1',
      redirectPaths: ['/cb'],
      envNames: { clientSecret: 'AUTH_SECRET' },
    });
    const { env } = (applications.update.mock.calls[0] as unknown[])[1] as {
      env: Array<{ name: string }>;
    };
    expect(env.map((e) => e.name)).toContain('AUTH_SECRET');
  });

  it('deletes the client it made when the application cannot be updated', async () => {
    const { service, pool, applications } = build();
    applications.update.mockRejectedValueOnce(new Error('db down'));
    await expect(
      service.connect(USER, 'app1', {
        identityInstallId: 'inst-1',
        redirectPaths: ['/cb'],
      }),
    ).rejects.toThrow('db down');
    expect(pool.deleteClient).toHaveBeenCalledWith('p1', 'a1');
  });

  it('refuses a second identity on the same application', async () => {
    const { service } = build();
    await service.connect(USER, 'app1', {
      identityInstallId: 'inst-1',
      redirectPaths: ['/cb'],
    });
    await expect(
      service.connect(USER, 'app1', {
        identityInstallId: 'inst-1',
        redirectPaths: ['/cb'],
      }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('removes the client and the three variables on disconnect', async () => {
    const { service, pool, applications } = build();
    await service.connect(USER, 'app1', {
      identityInstallId: 'inst-1',
      redirectPaths: ['/cb'],
    });
    applications.update.mockClear();
    await service.disconnect(USER, 'app1');
    expect(pool.deleteClient).toHaveBeenCalledWith('p1', 'a1');
    const { env } = (applications.update.mock.calls[0] as unknown[])[1] as {
      env: Array<{ name: string }>;
    };
    expect(env.map((e) => e.name)).toEqual(['KEEP']);
  });
});

describe('the sign-in client of an application that is going for good', () => {
  const LINK = {
    id: 'l1',
    applicationId: 'app1',
    identityInstallId: 'inst-1',
    projectId: 'p1',
    clientAppId: 'a1',
  };

  it('is taken back without touching the application', async () => {
    const { service, pool, stored, applications, deploy } = build();
    stored.link = LINK;
    await service.forget('app1');
    expect(pool.deleteClient).toHaveBeenCalledWith('p1', 'a1');
    expect(stored.link).toBeUndefined();
    expect(applications.update).not.toHaveBeenCalled();
    expect(deploy.deploy).not.toHaveBeenCalled();
    await service.forget('app1');
    expect(pool.deleteClient).toHaveBeenCalledTimes(1);
  });

  it('stays on record while the identity install refuses', async () => {
    const { service, pool, stored } = build();
    stored.link = LINK;
    pool.deleteClient.mockRejectedValue(new Error('unavailable'));
    await expect(service.forget('app1')).rejects.toThrow('unavailable');
    expect(stored.link).toBe(LINK);
  });

  it('went with an identity install that is gone', async () => {
    const { service, pool, stored, applications } = build();
    stored.link = LINK;
    applications.findByCatalogInstall.mockResolvedValue([]);
    await service.forget('app1');
    expect(pool.deleteClient).not.toHaveBeenCalled();
    expect(stored.link).toBeUndefined();
  });

  it.each([
    ['deleted', { status: 'deleted', deletedAt: new Date() }, true],
    ['lost', { status: 'lost' }, false],
  ])(
    'leaves only the link to remove when the cluster of the identity install was %s',
    async (_how, cluster, nothingLeft) => {
      const { service, pool, stored, clusters } = build();
      stored.link = LINK;
      clusters.findOne.mockResolvedValue(cluster);
      pool.deleteClient.mockRejectedValue(new Error('fetch failed'));
      await expect(service.forget('app1')).resolves.toBe(nothingLeft);
      expect(pool.deleteClient).not.toHaveBeenCalled();
      expect(stored.link).toBeUndefined();
    },
  );

  it.each(['ready', 'stopped', 'deleting', 'deletion_failed'])(
    'waits for an identity install whose cluster is %s',
    async (status) => {
      const { service, pool, stored, clusters } = build();
      stored.link = LINK;
      clusters.findOne.mockResolvedValue({ status });
      pool.deleteClient.mockRejectedValue(new Error('fetch failed'));
      await expect(service.forget('app1')).rejects.toThrow('fetch failed');
      expect(stored.link).toBe(LINK);
    },
  );
});
