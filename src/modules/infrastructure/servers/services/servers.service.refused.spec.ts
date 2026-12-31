jest.mock('@kubernetes/client-node', () => ({}));

import { OperationFailedError } from '../../../providers/module-host/operation-runner';
import { ServersService } from './servers.service';

const noRoom = new OperationFailedError(
  'No room for this machine.',
  { key: 'k', method: 'servers.create', resources: [] } as never,
  { code: 'capacity', message: 'x', retryable: true } as never,
);

async function said(error: Error, lastAttempt: boolean) {
  const provider = { listServersAsDto: jest.fn().mockRejectedValue(error) };
  const service = new ServersService(
    ...([{}, {}, { getProvider: () => provider }] as never as [
      never,
      never,
      never,
      never,
      never,
      never,
      never,
      never,
      never,
    ]),
  );
  const update = jest.fn();
  Object.assign(service, { updateOperationStatus: update });
  await expect(
    service.processCreateServer(
      { operationId: 'o1', config: { name: 'shop-master' } } as never,
      lastAttempt,
    ),
  ).rejects.toBe(error);
  const [, status, metadata] = update.mock.calls.at(-1);
  return { status, refused: metadata.refused, soldOut: metadata.soldOut };
}

describe('what whoever waits for a server is told', () => {
  it('is nothing final while it is tried again', async () => {
    const { status } = await said(new Error('socket hang up'), false);
    expect(status).toBe('IN_PROGRESS');
  });

  it('is that it failed at the last attempt', async () => {
    expect(await said(new Error('socket hang up'), true)).toEqual({
      status: 'FAILED',
      refused: false,
      soldOut: false,
    });
  });

  it('is that it failed at once when the provider has no room for it', async () => {
    expect(await said(noRoom, false)).toEqual({
      status: 'FAILED',
      refused: true,
      soldOut: true,
    });
  });
});
