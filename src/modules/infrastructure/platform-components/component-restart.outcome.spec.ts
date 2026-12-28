jest.mock('@kubernetes/client-node', () => ({}));

import { ComponentRestartProbe, restarted } from './component-restart.outcome';

const running = (over: object = {}) => ({
  metadata: { generation: 2 },
  spec: { replicas: 1 },
  status: {
    observedGeneration: 2,
    replicas: 1,
    updatedReplicas: 1,
    readyReplicas: 1,
    ...over,
  },
});

describe('a part that restarts', () => {
  it('is back when only the new copies are left and they are ready', () => {
    expect(restarted('Deployment', running())).toBe(true);
    expect(restarted('Deployment', running({ replicas: 2 }))).toBe(false);
    expect(restarted('Deployment', running({ observedGeneration: 1 }))).toBe(
      false,
    );
    expect(restarted('StatefulSet', running({ readyReplicas: 0 }))).toBe(false);
    expect(restarted('Deployment', null)).toBe(false);
  });

  it('is counted per server when it runs on every server', () => {
    const daemon = (updated: number) => ({
      metadata: { generation: 2 },
      status: {
        observedGeneration: 2,
        desiredNumberScheduled: 3,
        updatedNumberScheduled: updated,
        numberReady: 3,
      },
    });
    expect(restarted('DaemonSet', daemon(3))).toBe(true);
    expect(restarted('DaemonSet', daemon(1))).toBe(false);
  });
});

describe('a component that restarts', () => {
  const look = (answer: object, resources: Record<string, unknown>) =>
    new ComponentRestartProbe({
      readWorkloads: async () =>
        Object.entries(resources).map(([id, resource]) => ({
          id,
          kind: 'Deployment',
          resource,
        })),
    } as never).look({
      args: {
        params: { clusterId: 'c', componentKey: 'grafana' },
        query: {},
        body: null,
      },
      result: answer,
      since: new Date(),
      commandId: 'command-1',
    });
  const answer = {
    restartedResources: ['Deployment/grafana'],
    missingResources: [],
    skippedResources: ['Service/grafana (not restartable)'],
  };

  it('is done when it is back, whatever has nothing to restart', async () => {
    await expect(
      look(answer, { 'Deployment/grafana': running() }),
    ).resolves.toMatchObject({ state: 'succeeded' });
    await expect(
      look(answer, { 'Deployment/grafana': running({ readyReplicas: 0 }) }),
    ).resolves.toMatchObject({ state: 'waiting' });
  });

  it('says which part was refused', async () => {
    await expect(
      look(
        { ...answer, skippedResources: ['Deployment/agent (forbidden)'] },
        { 'Deployment/grafana': running(), 'Deployment/agent': running() },
      ),
    ).resolves.toMatchObject({
      state: 'failed',
      reason: 'partly_done',
      says: expect.stringContaining('Deployment/agent (forbidden)'),
    });
  });

  it('fails when nothing was restarted', async () => {
    await expect(
      look({ ...answer, restartedResources: [] }, {}),
    ).resolves.toMatchObject({ state: 'failed', reason: 'not_restarted' });
  });
});
