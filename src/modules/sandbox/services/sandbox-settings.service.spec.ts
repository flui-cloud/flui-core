import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import {
  ClusterStatus,
  ClusterType,
} from '../../infrastructure/clusters/entities/cluster.entity';
import { SandboxSettingsEntity } from '../entities/sandbox-settings.entity';
import { SandboxTenantState } from '../entities/sandbox-tenant.entity';
import { applySandboxOverrides } from '../sandbox-overrides';
import {
  loadSandboxConfig,
  sandboxEnvironmentSettings,
} from '../sandbox.config';
import {
  overridesOf,
  SandboxSettingsService,
} from './sandbox-settings.service';

const ENV_CLUSTER = '11111111-1111-4111-8111-111111111111';
const NEW_CLUSTER = '22222222-2222-4222-8222-222222222222';

function build(claimedOn: Record<string, number> = {}) {
  let stored: SandboxSettingsEntity | null = null;
  const rows = {
    findOne: jest.fn(async () => stored),
    create: jest.fn((v: SandboxSettingsEntity) => ({ ...v })),
    save: jest.fn(async (v: SandboxSettingsEntity) => {
      stored = { ...v, updatedAt: new Date('2026-12-05T09:00:00Z') };
      return stored;
    }),
  };
  const clusters = {
    findOne: jest.fn(async ({ where: { id } }: { where: { id: string } }) => {
      if (id === NEW_CLUSTER) {
        return {
          id,
          name: 'sbx-contabo',
          status: ClusterStatus.READY,
          clusterType: ClusterType.WORKLOAD,
        };
      }
      if (id === ENV_CLUSTER) {
        return {
          id,
          name: 'demo-cluster-2',
          status: ClusterStatus.READY,
          clusterType: ClusterType.WORKLOAD,
        };
      }
      if (id === 'control') {
        return {
          id,
          name: 'control-cluster',
          status: ClusterStatus.READY,
          clusterType: ClusterType.CONTROL,
        };
      }
      if (id === 'legacy-control') {
        return {
          id,
          name: 'observability',
          status: ClusterStatus.READY,
          clusterType: ClusterType.OBSERVABILITY,
        };
      }
      if (id === 'creating') {
        return {
          id,
          name: 'half',
          status: ClusterStatus.CREATING,
          clusterType: ClusterType.WORKLOAD,
        };
      }
      return null;
    }),
  };
  const tenants = {
    count: jest.fn(
      async ({
        where,
      }: {
        where: { state: SandboxTenantState; clusterId?: string };
      }) =>
        where.clusterId
          ? (claimedOn[where.clusterId] ?? 0)
          : Object.values(claimedOn).reduce((a, b) => a + b, 0),
    ),
  };
  const service = new SandboxSettingsService(
    rows as never,
    clusters as never,
    tenants as never,
  );
  return { service, rows };
}

describe('SandboxSettingsService', () => {
  const saved = { ...process.env };
  beforeEach(() => {
    process.env.SANDBOX_CLUSTER_ID = ENV_CLUSTER;
    process.env.SANDBOX_ACCEPTING_CLAIMS = 'true';
    process.env.SANDBOX_MAX_SLOTS = '6';
    delete process.env.SANDBOX_TRIAL_REQUEST_URL;
    delete process.env.SANDBOX_TRIAL_REQUEST_TOKEN;
    applySandboxOverrides({});
  });
  afterAll(() => {
    process.env = saved;
    applySandboxOverrides({});
  });

  it('pauses without a restart, and null hands the setting back to the environment', async () => {
    const { service } = build();
    const config = loadSandboxConfig();
    expect(config.acceptingClaims).toBe(true);

    const paused = await service.update({ acceptingClaims: false }, 'owner');
    expect(paused.acceptingClaims).toBe(false);
    expect(paused.acceptingClaimsSource).toBe('set');
    expect(config.acceptingClaims).toBe(false);
    expect(loadSandboxConfig().acceptingClaims).toBe(false);

    const back = await service.update({ acceptingClaims: null }, 'owner');
    expect(back.acceptingClaims).toBe(true);
    expect(back.acceptingClaimsSource).toBe('environment');
    expect(config.acceptingClaims).toBe(true);
  });

  it('takes zero areas as zero, from the environment and when set', async () => {
    process.env.SANDBOX_MAX_SLOTS = '0';
    expect(sandboxEnvironmentSettings().maxSlots).toBe(0);
    expect(loadSandboxConfig().maxSlots).toBe(0);
    process.env.SANDBOX_MAX_SLOTS = '6';
    const { service } = build();
    await service.update({ maxSlots: 0 }, 'owner');
    expect(loadSandboxConfig().maxSlots).toBe(0);
  });

  it('moves guests to a ready cluster, and names it', async () => {
    const { service } = build();
    const view = await service.setCluster(NEW_CLUSTER, 'owner');
    expect(view.clusterId).toBe(NEW_CLUSTER);
    expect(view.clusterName).toBe('sbx-contabo');
    expect(view.clusterStatus).toBe(ClusterStatus.READY);
    expect(view.clusterSource).toBe('set');
    expect(loadSandboxConfig().clusterId).toBe(NEW_CLUSTER);

    const back = await service.setCluster(null, 'owner');
    expect(back.clusterId).toBe(ENV_CLUSTER);
    expect(back.clusterSource).toBe('environment');
  });

  it('refuses a cluster that does not exist or is not ready', async () => {
    const { service } = build();
    await expect(service.setCluster('nope', 'owner')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(service.setCluster('creating', 'owner')).rejects.toThrow(
      /ready cluster only/,
    );
  });

  it('keeps guests off the control cluster', async () => {
    const { service, rows } = build();
    await expect(service.setCluster('control', 'owner')).rejects.toThrow(
      /control cluster/,
    );
    await expect(
      service.setCluster('legacy-control', 'owner', true),
    ).rejects.toThrow(/control cluster/);
    expect(rows.save).not.toHaveBeenCalled();
    expect(loadSandboxConfig().clusterId).toBe(ENV_CLUSTER);
  });

  it('will not leave guests behind on the old cluster unless told to', async () => {
    const { service } = build({ [ENV_CLUSTER]: 2 });
    await expect(
      service.setCluster(NEW_CLUSTER, 'owner'),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(loadSandboxConfig().clusterId).toBe(ENV_CLUSTER);
    const forced = await service.setCluster(NEW_CLUSTER, 'owner', true);
    expect(forced.clusterId).toBe(NEW_CLUSTER);
    expect(forced.claimedAreas).toBe(2);
  });

  it('maps a stored row to overrides, leaving null columns to the environment', () => {
    expect(overridesOf(null)).toEqual({});
    expect(
      overridesOf({
        id: 1,
        acceptingClaims: false,
        clusterId: null,
        maxSlots: 0,
      } as SandboxSettingsEntity),
    ).toEqual({ acceptingClaims: false, maxSlots: 0 });
  });

  describe('trial requests', () => {
    const TOKEN = 'a'.repeat(40);
    const sha = (v: string) => createHash('sha256').update(v).digest('hex');

    it('keeps only the fingerprint of the token, and never shows it back', async () => {
      const { service, rows } = build();
      const view = await service.update(
        {
          trialRequestUrl: 'https://flui.cloud/try#space',
          trialRequestToken: TOKEN,
        },
        'owner',
      );
      const stored = rows.save.mock.calls.at(-1)?.[0] as SandboxSettingsEntity;
      expect(stored.trialRequestTokenHash).toBe(sha(TOKEN));
      expect(JSON.stringify(stored)).not.toContain(TOKEN);
      expect(view.trialRequestToken).toBe(true);
      expect(view.trialRequestTokenSource).toBe('set');
      expect(JSON.stringify(view)).not.toContain(TOKEN);
      expect(view.trialRequestUrl).toBe('https://flui.cloud/try#space');
    });

    it('puts both in force without a restart, through the stored value first', async () => {
      process.env.SANDBOX_TRIAL_REQUEST_URL = 'https://env.example/ask';
      const config = loadSandboxConfig();
      expect(config.trial.requestUrl).toBe('https://env.example/ask');
      expect(config.trial.requestTokenHash).toBeNull();
      const { service } = build();
      await service.update(
        {
          trialRequestUrl: 'https://flui.cloud/try#space',
          trialRequestToken: TOKEN,
        },
        'owner',
      );
      expect(config.trial.requestUrl).toBe('https://flui.cloud/try#space');
      expect(config.trial.requestTokenHash).toBe(sha(TOKEN));

      const back = await service.update(
        { trialRequestUrl: null, trialRequestToken: null },
        'owner',
      );
      expect(config.trial.requestUrl).toBe('https://env.example/ask');
      expect(config.trial.requestTokenHash).toBeNull();
      expect(back.trialRequestUrlSource).toBe('environment');
      expect(back.trialRequestToken).toBe(false);
    });

    it('refuses a token shorter than 32 characters', async () => {
      const { service, rows } = build();
      await expect(
        service.update({ trialRequestToken: 'short' }, 'owner'),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(rows.save).not.toHaveBeenCalled();
    });
  });
});
