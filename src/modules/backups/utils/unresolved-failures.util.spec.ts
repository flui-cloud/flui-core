import { unresolvedFailures } from './unresolved-failures.util';

const at = (h: number) => new Date(Date.UTC(2026, 9, 1, h));

describe('unresolvedFailures', () => {
  it('forgets a failure the same policy has since run past', () => {
    expect(
      unresolvedFailures([
        { id: '1', policyId: 'p', status: 'failed', createdAt: at(4) },
        { id: '2', policyId: 'p', status: 'completed', createdAt: at(8) },
      ]),
    ).toBe(0);
  });

  it('counts a policy whose newest run failed once, however often it failed', () => {
    expect(
      unresolvedFailures([
        { id: '1', policyId: 'p', status: 'failed', createdAt: at(4) },
        { id: '2', policyId: 'p', status: 'cancelled', createdAt: at(8) },
        { id: '3', policyId: 'q', status: 'completed', createdAt: at(9) },
      ]),
    ).toBe(1);
  });

  it('counts each failed run no policy owns', () => {
    expect(
      unresolvedFailures([
        { id: '1', policyId: null, status: 'failed', createdAt: at(4) },
        { id: '2', policyId: null, status: 'completed', createdAt: at(5) },
      ]),
    ).toBe(1);
  });

  it('does not count a run held up only by volumes awaiting a decision', () => {
    const waiting = {
      volumesNeedingDecision: [{ volume: 'data', reason: 'being written to' }],
      volumesFailed: [],
    };
    expect(
      unresolvedFailures([
        { id: '1', policyId: 'p', status: 'failed', createdAt: at(4) },
        {
          id: '2',
          policyId: 'p',
          status: 'failed',
          createdAt: at(8),
          metadata: waiting,
        },
        {
          id: '3',
          policyId: null,
          status: 'failed',
          createdAt: at(9),
          metadata: waiting,
        },
      ]),
    ).toBe(0);
  });

  it('still counts a run where a volume failed beside one awaiting a decision', () => {
    expect(
      unresolvedFailures([
        {
          id: '1',
          policyId: 'p',
          status: 'failed',
          createdAt: at(4),
          metadata: {
            volumesNeedingDecision: [{ volume: 'data' }],
            volumesFailed: [{ volume: 'uploads', reason: 'timeout' }],
          },
        },
      ]),
    ).toBe(1);
  });
});
