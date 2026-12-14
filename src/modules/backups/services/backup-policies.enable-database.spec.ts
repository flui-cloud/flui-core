jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jose', () => ({}));

import { BadRequestException } from '@nestjs/common';
import { BackupPoliciesService } from './backup-policies.service';
import { BackupEngineClass } from '../enums/backup-engine-class.enum';
import { BackupScope } from '../enums/backup-scope.enum';
import { DestinationRole } from '../enums/destination-role.enum';

/**
 * A destination on the cluster's own provider answered "Internal server
 * error": the engine wrote its config into the database and ran stanza-create
 * against the destination before the provider check ever ran.
 */
describe('turning continuous backup on for a database', () => {
  const sameProvider = new BadRequestException(
    'Backup destination is on the same provider (hetzner) as its cluster.',
  );

  const make = (opts: { placement?: Error; enable?: Error } = {}) => {
    const engine = {
      engine: 'pgbackrest',
      enable: jest.fn(async () => {
        if (opts.enable) throw opts.enable;
      }),
      disable: jest.fn(async () => undefined),
    };
    const repo = {
      findDbPolicyForApp: jest.fn(async () => null),
      create: jest.fn((p: any) => p),
      save: jest.fn(async (p: any) => ({ ...p, id: 'p1' })),
      saveDestinations: jest.fn(async () => []),
      findById: jest.fn(async () => ({ id: 'p1', destinations: [] })),
    };
    const placement = {
      assertOffProvider: jest.fn(async () => {
        if (opts.placement) throw opts.placement;
      }),
    };
    const engines = {
      chooseFor: jest.fn(async () => engine),
      supports: jest.fn(() => false),
    };
    const service = new BackupPoliciesService(
      repo as any,
      placement as any,
      {} as any,
      engines as any,
    );
    return { service, engine, repo };
  };

  const dto = {
    name: 'n',
    clusterId: 'c',
    engineClass: BackupEngineClass.DATABASE,
    scope: BackupScope.APPLICATIONS,
    scopeSelector: { applicationIds: ['a'] },
    destinations: [{ destinationId: 'd', role: DestinationRole.PRIMARY }],
  };
  const destination = { id: 'd' } as any;

  it('refuses a destination on the same provider before touching the database', async () => {
    const { service, engine, repo } = make({ placement: sameProvider });
    await expect(
      service.enableDatabase('u', dto as any, destination),
    ).rejects.toBe(sameProvider);
    expect(engine.enable).not.toHaveBeenCalled();
    expect(repo.save).not.toHaveBeenCalled();
  });

  it('says why the engine could not be turned on, as a refusal and not a server error', async () => {
    const { service, repo } = make({
      enable: new Error('exec failed: command terminated with exit code 39'),
    });
    const err = await service
      .enableDatabase('u', dto as any, destination)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect((err as Error).message).toContain('no policy was created');
    expect((err as Error).message).toContain('exit code 39');
    expect((err as Error).message).toContain('flui backup destination test d');
    expect(repo.save).not.toHaveBeenCalled();
  });

  it('keeps a refusal the engine already worded', async () => {
    const notRunning = new BadRequestException('The database is not running');
    const { service } = make({ enable: notRunning });
    await expect(
      service.enableDatabase('u', dto as any, destination),
    ).rejects.toBe(notRunning);
  });

  it('turns the engine on, then saves the policy', async () => {
    const { service, engine, repo } = make();
    await service.enableDatabase('u', dto as any, destination);
    expect(engine.enable).toHaveBeenCalledTimes(1);
    expect(repo.save).toHaveBeenCalledTimes(1);
  });
});
