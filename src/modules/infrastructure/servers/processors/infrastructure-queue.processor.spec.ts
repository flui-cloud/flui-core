jest.mock('@kubernetes/client-node', () => ({}));

import { InfrastructureQueueProcessor } from './infrastructure-queue.processor';
import { OperationFailedError } from '../../../providers/module-host/operation-runner';

const refused = (retryable: boolean, code = 'quota') =>
  new OperationFailedError(
    'This subscription of Azure has reached a limit.',
    { key: 'k', method: 'servers.create', resources: [] } as never,
    { code, message: 'x', retryable } as never,
  );

async function tried(error: Error, attemptsMade = 0) {
  const job = {
    id: 1,
    progress: jest.fn(),
    discard: jest.fn(),
    data: {},
    attemptsMade,
    opts: { attempts: 3 },
  };
  const processCreateServer = jest.fn().mockRejectedValue(error);
  const processor = new InfrastructureQueueProcessor({
    processCreateServer,
  } as never);
  await expect(processor.handleCreateServer(job as never)).rejects.toBe(error);
  expect(processCreateServer).toHaveBeenCalledWith({}, attemptsMade === 2);
  return job.discard.mock.calls.length;
}

describe('a server the provider did not make', () => {
  it('is not asked for again when the provider would only refuse again', async () => {
    expect(await tried(refused(false))).toBe(1);
    expect(await tried(refused(true, 'capacity'))).toBe(1);
  });

  it('is asked for again when it may go better, or nobody knows', async () => {
    expect(await tried(refused(true, 'timeout'))).toBe(0);
    expect(await tried(new Error('socket hang up'))).toBe(0);
    expect(await tried(new Error('socket hang up'), 2)).toBe(0);
  });
});
