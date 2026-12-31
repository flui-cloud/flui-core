jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('../../access/services/key-storage.service', () => ({
  KeyStorageService: class KeyStorageService {},
}));
jest.mock('../../mail/services/identity-email-setup.service', () => ({
  ...jest.requireActual('../../mail/services/identity-email-setup.service'),
  IdentityEmailSetupService: class IdentityEmailSetupService {},
}));

import {
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import {
  AppIdentityEmailService,
  appIdentityEmailEndpoint,
} from './app-identity-email.service';
import { IdentityEmailService } from '../../mail/services/identity-email.service';
import { IN_CLUSTER_API_URL } from '../../dns/utils/gateway-forward-auth-address.util';
import { identitySignatureHeader } from '../../mail/utils/identity-email-signature.util';
import type { IdentityEmailProvider } from '../../mail/utils/identity-email-provider.util';
import type { AppIdentityEmailProviderEntity } from '../../mail/entities/app-identity-email-provider.entity';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const IN_CLUSTER = IN_CLUSTER_API_URL;

function lockingDataSource() {
  return {
    createQueryRunner: () => ({
      connect: async () => undefined,
      release: async () => undefined,
      query: async (sql: string) =>
        sql.includes('pg_try_advisory_lock') ? [{ held: true }] : [],
    }),
  };
}

function fakeZitadel(prefix: string) {
  const providers: IdentityEmailProvider[] = [];
  let next = 1;
  return {
    providers,
    listEmailProviders: jest.fn(async () => providers.map((p) => ({ ...p }))),
    addHttpEmailProvider: jest.fn(
      async (endpoint: string, description: string) => {
        const id = `${prefix}-p${next++}`;
        const signingKey = `key-${id}`;
        providers.push({
          id,
          description,
          state: 'EMAIL_PROVIDER_INACTIVE',
          http: { endpoint, signingKey },
        });
        return { id, signingKey };
      },
    ),
    updateHttpEmailProvider: jest.fn(
      async (id: string, endpoint: string, _d: string, rotate: boolean) => {
        const p = providers.find((x) => x.id === id)!;
        p.http = {
          endpoint,
          signingKey: rotate ? `rotated-${id}` : p.http!.signingKey,
        };
        return { signingKey: rotate ? `rotated-${id}` : null };
      },
    ),
    activateEmailProvider: jest.fn(async (id: string) => {
      for (const p of providers) {
        p.state =
          p.id === id ? 'EMAIL_PROVIDER_ACTIVE' : 'EMAIL_PROVIDER_INACTIVE';
      }
    }),
  };
}

interface Options {
  servers?: Array<{
    installId: string;
    managed?: boolean;
    clusterType?: string;
    unreachable?: boolean;
  }>;
  sender?: Record<string, unknown>;
  ready?: boolean;
}

function build(options: Options = {}) {
  const servers = (options.servers ?? [{ installId: A }]).map((s) => ({
    id: `srv-${s.installId}`,
    clusterId: `c-${s.installId}`,
    metadata: { composedComponent: 'zitadel', catalogInstallId: s.installId },
    env:
      s.managed === false
        ? []
        : [{ name: 'FLUI_SYSTEM_KEY', value: 'enc:k', secret: true }],
    spec: s,
  }));
  const pools = new Map(
    servers.map((s) => [s.metadata.catalogInstallId, fakeZitadel(s.id)]),
  );
  const rows = new Map<string, AppIdentityEmailProviderEntity>();
  const repo = {
    findOne: jest.fn(
      async ({ where }: { where: { installId: string } }) =>
        rows.get(where.installId) ?? null,
    ),
    find: jest.fn(async () => [...rows.values()]),
    upsert: jest.fn(async (fields: Partial<AppIdentityEmailProviderEntity>) => {
      const id = fields.installId!;
      rows.set(id, {
        ...(rows.get(id) ?? { active: false }),
        ...fields,
      } as AppIdentityEmailProviderEntity);
    }),
    delete: jest.fn(async ({ installId }: { installId: string }) => {
      rows.delete(installId);
    }),
  };
  const applications = {
    createQueryBuilder: () => {
      const qb = {
        where: () => qb,
        andWhere: () => qb,
        getMany: async () => servers,
      };
      return qb;
    },
  };
  const clusters = {
    findOne: jest.fn(async ({ where }: { where: { id: string } }) => {
      const s = servers.find((x) => x.clusterId === where.id);
      return { clusterType: s?.spec.clusterType ?? 'control' };
    }),
  };
  const installs = {
    findOne: jest.fn(async ({ where }: { where: { id: string } }) => ({
      id: where.id,
      displayName: `Login ${where.id.slice(0, 1)}`,
    })),
  };
  const resolver = {
    server: jest.fn(async (installId: string) => {
      const s = servers.find((x) => x.metadata.catalogInstallId === installId);
      if (!s) throw new NotFoundException(`No identity install ${installId}`);
      return s;
    }),
    resolve: jest.fn(async (installId: string) => {
      const s = servers.find((x) => x.metadata.catalogInstallId === installId)!;
      if (s.spec.unreachable) throw new Error('no public address yet');
      return { pool: pools.get(installId), issuer: 'https://id', server: s };
    }),
  };
  const system = {
    sender: jest.fn(
      async () =>
        options.sender ?? {
          email: 'noreply@example.com',
          name: 'Flui',
          provider: 'scaleway-tem',
        },
    ),
    senderReady: jest.fn(async () => options.ready ?? true),
    status: jest.fn(async () => ({ mailProvider: 'scaleway-tem' })),
    signingKey: jest.fn(async () => 'system-key'),
    recordDelivery: jest.fn(async () => undefined),
    recordFailure: jest.fn(async () => undefined),
  };
  const send = jest.fn(async () => ({
    provider: 'scaleway-tem',
    messageId: 'm1',
    accepted: 1,
  }));
  const limits = {
    reached: jest.fn(async () => null),
    record: jest.fn(async () => undefined),
  };
  const dedupe = {
    claim: jest.fn(async () => 'claimed'),
    sent: jest.fn(async () => undefined),
    release: jest.fn(async () => undefined),
  };
  const identityEmail = new IdentityEmailService(
    system as never,
    { send } as never,
    dedupe as never,
    limits as never,
  );
  const keys = {
    encryptKeyToString: (k: string) => `sealed:${k}`,
    decryptKeyFromString: (k: string) => k.replace(/^sealed:/, ''),
  };
  const service = new AppIdentityEmailService(
    repo as never,
    applications as never,
    clusters as never,
    installs as never,
    resolver as never,
    system as never,
    identityEmail,
    keys as never,
    lockingDataSource() as never,
  );
  return { service, rows, pools, system, send, limits, resolver, repo };
}

const BODY = {
  contextInfo: {
    recipientEmailAddress: 'visitor@example.com',
    eventType: 'user.human.invite.code.added',
  },
  templateData: {
    subject: 'You are invited',
    text: 'Accept with CODE-42',
    url: 'https://id.example.com/invite?code=CODE-42',
    buttonText: 'Accept',
  },
};
const RAW = JSON.stringify(BODY);
const signedWith = (key: string) =>
  identitySignatureHeader(Math.floor(Date.now() / 1000), RAW, key);

describe('sign-in mail for identity installs', () => {
  const env = { ...process.env };
  beforeEach(() => {
    process.env.KUBERNETES_SERVICE_HOST = 'kubernetes.default.svc';
    delete process.env.MAIL_IDENTITY_APP_INSTALLS;
    delete process.env.IDENTITY_EMAIL_APP_ENDPOINT_BASE;
    delete process.env.PUBLIC_API_URL;
    delete process.env.FLUI_API_ENDPOINT;
    delete process.env.API_BASE_URL;
    delete process.env.WEBHOOK_BASE_URL;
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => {
    process.env = { ...env };
    jest.restoreAllMocks();
  });

  it('creates the install’s provider pointing at its own address, seals its key and activates it', async () => {
    const { service, rows, pools } = build();
    const status = await service.sync(A);
    const pool = pools.get(A)!;
    expect(pool.addHttpEmailProvider).toHaveBeenCalledWith(
      `${IN_CLUSTER}/api/v1/identity/email/installs/${A}`,
      'Flui mail',
    );
    expect(pool.activateEmailProvider).toHaveBeenCalled();
    expect(rows.get(A)!.encryptedSigningKey).toBe(`sealed:key-srv-${A}-p1`);
    expect(status).toMatchObject({
      installId: A,
      state: 'active',
      reason: null,
    });
  });

  it('changes nothing on a second run, moves the address when it changed, and rotates a lost key', async () => {
    const { service, pools, rows } = build();
    await service.sync(A);
    const pool = pools.get(A)!;
    await service.sync(A);
    expect(pool.addHttpEmailProvider).toHaveBeenCalledTimes(1);
    expect(pool.updateHttpEmailProvider).not.toHaveBeenCalled();

    process.env.IDENTITY_EMAIL_APP_ENDPOINT_BASE =
      'https://tunnel.example.com/';
    await service.sync(A);
    expect(pool.updateHttpEmailProvider).toHaveBeenLastCalledWith(
      `srv-${A}-p1`,
      `https://tunnel.example.com/api/v1/identity/email/installs/${A}`,
      'Flui mail',
      false,
    );

    pool.providers[0].http!.signingKey = null;
    rows.get(A)!.encryptedSigningKey = null;
    await service.sync(A);
    expect(pool.updateHttpEmailProvider).toHaveBeenLastCalledWith(
      `srv-${A}-p1`,
      expect.any(String),
      'Flui mail',
      true,
    );
    expect(rows.get(A)!.encryptedSigningKey).toBe(`sealed:rotated-srv-${A}-p1`);
  });

  it('records an unreachable install and still converges the others, the system row untouched', async () => {
    const { service, rows, system } = build({
      servers: [{ installId: A, unreachable: true }, { installId: B }],
    });
    await service.tick();
    expect(rows.get(A)!.reason).toBe('identity_provider_unreachable');
    expect(rows.get(A)!.active).toBe(false);
    expect(rows.get(B)!.active).toBe(true);
    expect(system.recordDelivery).not.toHaveBeenCalled();
    expect(system.recordFailure).not.toHaveBeenCalled();
  });

  it('records a failed sync instead of throwing', async () => {
    const { service, rows, pools } = build();
    pools
      .get(A)!
      .listEmailProviders.mockRejectedValueOnce(new Error('permission denied'));
    const status = await service.sync(A);
    expect(status.state).toBe('error');
    expect(rows.get(A)!.lastSyncError).toContain('permission denied');
  });

  it('leaves an install that predates Flui’s key alone, and says so', async () => {
    const { service, pools, rows } = build({
      servers: [{ installId: A, managed: false }],
    });
    await service.sync(A);
    expect(rows.get(A)!.reason).toBe('unmanaged');
    expect(pools.get(A)!.listEmailProviders).not.toHaveBeenCalled();
  });

  it('touches nothing when the feature is turned off', async () => {
    process.env.MAIL_IDENTITY_APP_INSTALLS = 'false';
    const { service, pools, rows } = build();
    await service.sync(A);
    expect(rows.get(A)!.reason).toBe('disabled');
    expect(pools.get(A)!.listEmailProviders).not.toHaveBeenCalled();
  });

  it('waits for a ready sender before pointing an install at Flui', async () => {
    const { service, pools, rows } = build({ ready: false });
    await service.sync(A);
    expect(rows.get(A)!.reason).toBe('sender_not_ready');
    expect(pools.get(A)!.listEmailProviders).not.toHaveBeenCalled();
  });

  it('forgets the row of an install that is gone', async () => {
    const { service, rows } = build({ servers: [{ installId: A }] });
    rows.set(B, { installId: B, active: true } as never);
    await service.tick();
    expect(rows.has(B)).toBe(false);
    expect(rows.get(A)!.active).toBe(true);
  });

  it('converges an install that is not active before answering whether an invitation will leave', async () => {
    const { service } = build();
    await expect(service.readyToSend(A)).resolves.toEqual({
      state: 'active',
      reason: null,
    });
  });

  it('sends a message signed with the install’s own key, under its name, counted and recorded as that install', async () => {
    const { service, send, limits, rows } = build();
    await service.sync(A);
    const receipt = await service.receive(
      A,
      signedWith(`key-srv-${A}-p1`),
      RAW,
      BODY,
    );
    expect(receipt).toMatchObject({ sent: true });
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        from: { email: 'noreply@example.com', name: `Login 1` },
        reference: `identity:${A}`,
      }),
      undefined,
      { category: `identity:${A}` },
    );
    expect(limits.reached).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(Date),
      { perRecipientPerDay: 10, perHour: 30 },
      A,
    );
    expect(limits.record).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(Date),
      A,
    );
    expect(rows.get(A)!.lastDeliveryAt).toBeInstanceOf(Date);
  });

  it('refuses a message signed by another install, or by the system, with one answer for every refusal', async () => {
    const { service, send } = build({
      servers: [{ installId: A }, { installId: B }],
    });
    await service.sync(A);
    await service.sync(B);
    const refusals = [
      service.receive(A, signedWith(`key-srv-${B}-p1`), RAW, BODY),
      service.receive(A, signedWith('system-key'), RAW, BODY),
      service.receive(
        '33333333-3333-4333-8333-333333333333',
        signedWith(`key-srv-${A}-p1`),
        RAW,
        BODY,
      ),
      service.receive('not-a-uuid', signedWith(`key-srv-${A}-p1`), RAW, BODY),
    ];
    for (const refusal of refusals) {
      await expect(refusal).rejects.toEqual(
        new UnauthorizedException('Refused.'),
      );
    }
    expect(send).not.toHaveBeenCalled();
  });

  it('refuses mail for an install whose provider is not active', async () => {
    const { service, rows } = build();
    await service.sync(A);
    rows.get(A)!.active = false;
    await expect(
      service.receive(A, signedWith(`key-srv-${A}-p1`), RAW, BODY),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });
});

describe('where an identity install posts its mail', () => {
  it('uses the public address of the API wherever the install runs', () => {
    for (const onControlCluster of [true, false]) {
      expect(
        appIdentityEmailEndpoint(A, onControlCluster, {
          KUBERNETES_SERVICE_HOST: 'x',
          PUBLIC_API_URL: 'https://api.example.com/',
        }),
      ).toBe(`https://api.example.com/api/v1/identity/email/installs/${A}`);
    }
  });

  it('uses the in-cluster address only beside an API with no public one, and none from a workstation', () => {
    expect(
      appIdentityEmailEndpoint(A, true, { KUBERNETES_SERVICE_HOST: 'x' }),
    ).toBe(`${IN_CLUSTER}/api/v1/identity/email/installs/${A}`);
    expect(
      appIdentityEmailEndpoint(A, false, { KUBERNETES_SERVICE_HOST: 'x' }),
    ).toBeNull();
    expect(
      appIdentityEmailEndpoint(A, true, {
        PUBLIC_API_URL: 'https://api.example.com',
      }),
    ).toBeNull();
  });
});
