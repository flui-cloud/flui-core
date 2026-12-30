jest.mock('@kubernetes/client-node', () => ({}));

import { OperationStatus } from '../entities/infrastructure-operations.entity';
import { ServersService } from './servers.service';

function world(status: string, deleteServer = jest.fn()) {
  const update = jest.fn(async () => undefined);
  const emitFailed = jest.fn();
  const service = Object.create(ServersService.prototype) as ServersService;
  Object.assign(service, {
    logger: { log: jest.fn(), error: jest.fn(), debug: jest.fn() },
    operationRepository: { update },
    providerFactory: {
      getProvider: () => ({
        getServerStatus: async () => status,
        deleteServer,
      }),
    },
    infraGateway: {
      emitProgress: jest.fn(),
      emitCompleted: jest.fn(),
      emitFailed,
    },
    waitForDeletionComplete: async () => undefined,
    invalidateInstancesCache: async () => undefined,
  });
  return {
    deleteServer,
    emitFailed,
    statuses: () =>
      (update.mock.calls as unknown as Array<[string, { status: string }]>).map(
        ([, change]) => change.status,
      ),
    run: (lastAttempt?: boolean) =>
      service.processDeleteServer(
        {
          operationId: 'op',
          config: { server_id: '1', provider: 'hetzner', force: true },
        } as never,
        lastAttempt,
      ),
  };
}

describe('deleting a server', () => {
  it('completes without asking the provider to delete one that is already gone', async () => {
    const t = world('not-found');
    await t.run();
    expect(t.deleteServer).not.toHaveBeenCalled();
    expect(t.statuses().at(-1)).toBe(OperationStatus.COMPLETED);
  });

  it('is called failed only once no attempt is left', async () => {
    const refused = jest.fn().mockRejectedValue(new Error('locked'));
    const early = world('running', refused);
    await expect(early.run(false)).rejects.toThrow('locked');
    expect(early.statuses()).not.toContain(OperationStatus.FAILED);
    expect(early.emitFailed).not.toHaveBeenCalled();

    const last = world('running', refused);
    await expect(last.run(true)).rejects.toThrow('locked');
    expect(last.statuses().at(-1)).toBe(OperationStatus.FAILED);
    expect(last.emitFailed).toHaveBeenCalledTimes(1);
  });
});
