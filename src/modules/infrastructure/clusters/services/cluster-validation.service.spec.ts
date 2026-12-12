// cluster-validation.service.ts pulls in ManagementService, whose import graph
// reaches ESM-only packages ts-jest cannot transform (see
// clusters.controller.fence.spec.ts for the same guard) — none of them are
// exercised by these tests.
jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));

import { ConflictException } from '@nestjs/common';
import { ClusterValidationService } from './cluster-validation.service';
import { ClusterStatus } from '../entities/cluster.entity';
import { CloudProvider } from '../../../providers/enums/cloud-provider.enum';

describe('ClusterValidationService.checkNameAvailability', () => {
  function build({
    existingCluster = null,
    servers = [],
    listServersAsDto = jest.fn().mockResolvedValue(servers),
  }: {
    existingCluster?: unknown;
    servers?: Array<{ name: string }>;
    listServersAsDto?: jest.Mock;
  } = {}) {
    const clusterRepo = {
      findOne: jest.fn().mockResolvedValue(existingCluster),
    };
    const managementService = {};
    const providerFactory = {
      getProvider: jest.fn().mockReturnValue({ listServersAsDto }),
    };
    const cacheStore = new Map<string, unknown>();
    const cacheService = {
      get: jest.fn((key: string) => Promise.resolve(cacheStore.get(key))),
      set: jest.fn((key: string, value: unknown) => {
        cacheStore.set(key, value);
        return Promise.resolve();
      }),
    };
    const service = new ClusterValidationService(
      clusterRepo as never,
      managementService as never,
      providerFactory as never,
      cacheService as never,
    );
    return {
      service,
      clusterRepo,
      providerFactory,
      cacheService,
      listServersAsDto,
    };
  }

  it('is unavailable when a non-deleted cluster already owns the name', async () => {
    const { service, providerFactory } = build({
      existingCluster: { id: 'c1', name: 'workload-1' },
    });

    const result = await service.checkNameAvailability(
      'workload-1',
      CloudProvider.OVH,
    );

    expect(result).toEqual({
      available: false,
      reason: "Cluster with name 'workload-1' already exists",
    });
    // The DB collision is conclusive on its own — no need to spend a provider call.
    expect(providerFactory.getProvider).not.toHaveBeenCalled();
  });

  it('is unavailable when the DB is free but the provider still has "<name>-master"', async () => {
    const { service } = build({
      existingCluster: null,
      servers: [{ name: 'workload-1-master' }],
    });

    const result = await service.checkNameAvailability(
      'workload-1',
      CloudProvider.OVH,
    );

    expect(result.available).toBe(false);
    expect(result.reason).toMatch(/workload-1-master/);
    expect(result.reason).toMatch(/ovh/i);
  });

  it('is available when neither the DB nor the provider have a collision', async () => {
    const { service } = build({ servers: [{ name: 'some-other-master' }] });

    const result = await service.checkNameAvailability(
      'workload-1',
      CloudProvider.OVH,
    );

    expect(result).toEqual({ available: true });
  });

  it('fails open (available) when the provider call errors — this is a best-effort backstop, not the only guard', async () => {
    const { service } = build({
      listServersAsDto: jest.fn().mockRejectedValue(new Error('OVH API down')),
    });

    const result = await service.checkNameAvailability(
      'workload-1',
      CloudProvider.OVH,
    );

    expect(result).toEqual({ available: true });
  });

  it('excludes soft-deleted clusters from the DB collision check', async () => {
    const { service, clusterRepo } = build();

    await service.checkNameAvailability('workload-1', CloudProvider.OVH);

    expect(clusterRepo.findOne).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ name: 'workload-1' }),
      }),
    );
    const whereArg = clusterRepo.findOne.mock.calls[0][0].where;
    expect(whereArg.status._type).toBe('not');
    expect(whereArg.status._value).toBe(ClusterStatus.DELETED);
    // A destroyed cluster a late job left in `error`.
    expect(whereArg.deletedAt._type).toBe('isNull');
  });

  it('reuses the provider server list across calls instead of re-scanning per candidate name', async () => {
    const { service, providerFactory, listServersAsDto } = build({
      servers: [{ name: 'some-other-master' }],
    });

    await service.checkNameAvailability('workload-1', CloudProvider.OVH);
    await service.checkNameAvailability('workload-2', CloudProvider.OVH);

    expect(providerFactory.getProvider).toHaveBeenCalledTimes(1);
    expect(listServersAsDto).toHaveBeenCalledTimes(1);
  });
});

describe('ClusterValidationService.validateCreateClusterRequest — name gate', () => {
  it('throws ConflictException with the availability reason when the name is taken', async () => {
    const clusterRepo = {
      findOne: jest.fn().mockResolvedValue({ id: 'c1', name: 'workload-1' }),
    };
    const providerFactory = { getProvider: jest.fn() };
    const cacheService = { get: jest.fn(), set: jest.fn() };
    const service = new ClusterValidationService(
      clusterRepo as never,
      {} as never,
      providerFactory as never,
      cacheService as never,
    );

    await expect(
      service.validateCreateClusterRequest({
        name: 'workload-1',
        provider: CloudProvider.OVH,
      } as never),
    ).rejects.toThrow(ConflictException);
  });
});

describe('ClusterValidationService node size', () => {
  function build(
    sizes: Array<{ id: string; name: string; architecture: string }>,
  ) {
    const getNodeSizes = jest.fn().mockResolvedValue(sizes);
    const service = new ClusterValidationService(
      {} as never,
      { getNodeSizes } as never,
      {} as never,
      {} as never,
    );
    const validate = (nodeSize: string) =>
      (
        service as unknown as {
          validateNodeSize(
            p: string,
            r: string,
            n: string,
          ): Promise<string | null>;
        }
      ).validateNodeSize('scaleway', 'fr-par-1', nodeSize);
    return { validate, getNodeSizes };
  }

  it('allows an arm server type and warns about it', async () => {
    const { validate, getNodeSizes } = build([
      { id: 'DEV1-M', name: 'DEV1-M', architecture: 'x86' },
      { id: 'COPARM1-2C-8G', name: 'COPARM1-2C-8G', architecture: 'arm' },
    ]);

    await expect(validate('COPARM1-2C-8G')).resolves.toBe(
      'Arm server: apps deployed from a repository are built for x86 and will not run on it. Catalog apps run normally.',
    );
    expect(getNodeSizes).toHaveBeenCalledWith('scaleway', 'fr-par-1');
  });

  it('accepts an x86 server type without a warning', async () => {
    const { validate } = build([
      { id: 'DEV1-M', name: 'DEV1-M', architecture: 'x86' },
    ]);
    await expect(validate('DEV1-M')).resolves.toBeNull();
  });
});

describe('ClusterValidationService — a server the operator owns', () => {
  it('asks no provider for sizes or for leftover servers, since nothing is bought', async () => {
    const getNodeSizes = jest.fn();
    const providerFactory = { getProvider: jest.fn() };
    const service = new ClusterValidationService(
      { findOne: jest.fn().mockResolvedValue(null) } as never,
      { getNodeSizes } as never,
      providerFactory as never,
      { get: jest.fn(), set: jest.fn() } as never,
    );

    await expect(
      service.validateCreateClusterRequest({
        name: 'edge',
        provider: CloudProvider.BYOS,
        region: 'byos',
        nodeSize: 'byos',
      } as never),
    ).resolves.toBeNull();
    expect(getNodeSizes).not.toHaveBeenCalled();
    expect(providerFactory.getProvider).not.toHaveBeenCalled();
  });
});

describe('ClusterValidationService — a provider Flui does not buy from', () => {
  it('refuses it before anything else, with the way to add the server as one the person owns', async () => {
    const findOne = jest.fn();
    const getNodeSizes = jest.fn();
    const service = new ClusterValidationService(
      { findOne } as never,
      { getNodeSizes } as never,
      { getProvider: jest.fn() } as never,
      { get: jest.fn(), set: jest.fn() } as never,
    );

    const refusal = service.validateCreateClusterRequest({
      name: 'edge',
      provider: CloudProvider.CONTABO,
      region: 'EU',
      nodeSize: 'V45',
    } as never);

    await expect(refusal).rejects.toMatchObject({
      response: {
        code: 'PROVIDER_NOT_OFFERED',
        message: expect.stringContaining('--provider byos --host <address>'),
      },
    });
    expect(findOne).not.toHaveBeenCalled();
    expect(getNodeSizes).not.toHaveBeenCalled();
  });
});
