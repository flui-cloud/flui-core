import { FENCE_WAIT_NAME, fenceWaitProblem } from './fence-wait-problem.util';

const pod = (name: string, state: object, nodeName = 'worker-1') =>
  ({
    metadata: { name: 'web' },
    spec: { nodeName },
    status: { initContainerStatuses: [{ name, state }] },
  }) as never;

describe('a pod that waits for the rules of its space', () => {
  it('is said to, with the servers it waits on', () => {
    const waiting = { running: { startedAt: 'now' } };
    const said = fenceWaitProblem([
      pod(FENCE_WAIT_NAME, waiting, 'worker-2'),
      pod(FENCE_WAIT_NAME, waiting),
      pod(FENCE_WAIT_NAME, waiting),
    ]);
    expect(said).toContain('not in force on worker-1, worker-2.');
  });

  it('is not named for a pod past the wait, or one with a start of its own', () => {
    expect(
      fenceWaitProblem([
        pod(FENCE_WAIT_NAME, { terminated: { exitCode: 0 } }),
        pod('restore', { running: {} }),
        {} as never,
      ]),
    ).toBeNull();
  });
});
