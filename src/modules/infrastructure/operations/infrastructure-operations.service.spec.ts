import { InfrastructureOperationsService } from './infrastructure-operations.service';

describe('the time each step began', () => {
  afterEach(() => jest.useRealTimers());

  it('is kept from the first time the step is reported', async () => {
    const operation: Record<string, any> = {
      id: 'op',
      metadata: {
        operationSteps: [
          { step: 'init', description: 'Init', weight: 10 },
          { step: 'master', description: 'Master', weight: 90 },
        ],
      },
    };
    const repository = {
      findOne: async () => operation,
      save: async () => operation,
    };
    const service = new InfrastructureOperationsService(repository as never);

    jest.useFakeTimers({ now: new Date('2026-12-31T06:15:00Z') });
    await service.updateOperationStep('op', 0);
    jest.setSystemTime(new Date('2026-12-31T06:15:10Z'));
    await service.updateOperationStep('op', 1);
    jest.setSystemTime(new Date('2026-12-31T06:16:00Z'));
    await service.updateOperationStep('op', 1, 50);

    expect(operation.metadata.stepStartedAt).toEqual({
      init: '2026-12-31T06:15:00.000Z',
      master: '2026-12-31T06:15:10.000Z',
    });
  });
});
