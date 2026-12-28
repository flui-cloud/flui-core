jest.mock('@kubernetes/client-node', () => ({
  KubeConfig: class {},
  KubernetesObjectApi: { makeApiClient: () => ({}) },
  CoreV1Api: class {},
  Exec: class {},
  Metrics: class {},
  PatchStrategy: { MergePatch: 'application/merge-patch+json' },
}));

import { NEVER, firstValueFrom, take } from 'rxjs';
import { TopologyController } from './topology.controller';
import { SANDBOX_GUEST_REQUEST } from '../../sandbox/guards/sandbox-fence.guard';
import { noteSavedStacks } from '../utils/topology-saved-stacks.util';
import { WORLD_CLUSTERS } from '../../sandbox/stand-in/sandbox-world-topology-data';

function make() {
  const events = {
    snapshot: jest.fn(async () => ({ real: true })),
    changes$: NEVER,
  };
  const scope = {
    scope: jest.fn(async () => ({ scoped: true })),
    scopeStream: jest.fn(() => NEVER),
  };
  return {
    controller: new TopologyController(
      events as never,
      scope as never,
      {
        isMockMode: () => false,
        dashboardUrl: () => 'https://dashboard.example.com',
      } as never,
    ),
    events,
    scope,
  };
}

const user = { userId: 'u1' };

describe('TopologyController', () => {
  it('answers a visitor from the example world and never reads the real one', async () => {
    const { controller, events, scope } = make();
    const out = await controller.getTopology({
      user,
      [SANDBOX_GUEST_REQUEST]: { userId: 'u1', visitor: true },
    } as never);
    expect(out.version).toBe('2');
    expect(out.dashboardUrl).toBe('https://dashboard.example.com');
    expect(out.clusters.map((c) => c.id)).toEqual(
      WORLD_CLUSTERS.map((c) => c.id),
    );
    expect(events.snapshot).not.toHaveBeenCalled();
    expect(scope.scope).not.toHaveBeenCalled();
  });

  it('groups by saved stack only when asked, and never for a guest', async () => {
    const { controller, scope } = make();
    const apps = [{ id: 'web', clusterId: 'c1', stackId: 'app:web' }];
    noteSavedStacks(
      apps as never,
      new Map([['web', { id: 'web', name: 'web', stackId: 's1' }]]) as never,
      new Map([['s1', { id: 's1', name: 'Shop', clusterId: 'c1' }]]),
    );
    scope.scope.mockResolvedValue({
      apps,
      clusters: [],
      stacks: [
        { id: 'app:web', appIds: ['web'], clusterId: 'c1', name: 'web' },
      ],
      stats: {},
      projects: [],
    } as never);
    const ids = async (stacks?: string, guest?: object) =>
      (
        await controller.getTopology(
          { user, [SANDBOX_GUEST_REQUEST]: guest } as never,
          undefined,
          stacks,
        )
      ).stacks.map((s) => s.id);
    expect(await ids()).toEqual(['app:web']);
    expect(await ids('true')).toEqual(['s1']);
    expect(await ids('true', { userId: 'u1' })).toEqual(['app:web']);
  });

  it('narrows the real snapshot to the caller and says where the dashboard is', async () => {
    const { controller, scope } = make();
    const out = await controller.getTopology({ user } as never);
    expect(out).toEqual({
      scoped: true,
      dashboardUrl: 'https://dashboard.example.com',
    });
    expect(scope.scope).toHaveBeenCalledWith(user, { real: true }, false);
  });

  it('passes a request for platform apps on to the scope', async () => {
    const { controller, scope } = make();
    await controller.getTopology({ user } as never, '1');
    expect(scope.scope).toHaveBeenCalledWith(user, { real: true }, true);
  });

  it('shows a visitor the example platform apps only on request', async () => {
    const { controller } = make();
    const guest = {
      user,
      [SANDBOX_GUEST_REQUEST]: { userId: 'u1', visitor: true },
    } as never;
    const plain = await controller.getTopology(guest);
    const all = await controller.getTopology(guest, '1');
    expect(plain.apps.some((a) => a.kind === 'system')).toBe(false);
    expect(all.apps.some((a) => a.kind === 'system')).toBe(true);
    expect(all.apps.length).toBeGreaterThan(plain.apps.length);
  });

  it('shows a signed-in guest their own map from the real one, never the platform apps', async () => {
    const { controller, events, scope } = make();
    scope.scope.mockResolvedValueOnce({
      version: '2',
      generatedAt: 'now',
      clusters: [{ id: 'c1', name: 'demo-cluster-2', counts: {} }],
      servers: [{ id: 'n1', clusterId: 'c1' }],
      stacks: [],
      apps: [
        {
          id: 'a1',
          clusterId: 'c1',
          replicaCount: 1,
          primaryServerId: 'n1',
          replicas: [{ serverId: 'n1', count: 1 }],
          ramRequestMB: 64,
        },
      ],
      links: [],
      clusterLinks: [],
      projects: [],
      stats: { droppedApps: 4 },
    } as never);
    const out = await controller.getTopology(
      { user, [SANDBOX_GUEST_REQUEST]: { userId: 'u1' } } as never,
      '1',
    );
    expect(events.snapshot).toHaveBeenCalled();
    expect(scope.scope).toHaveBeenCalledWith(user, { real: true }, false);
    expect(out.servers).toEqual([]);
    expect(out.clusters[0].displayName).toBe('Your space');
    expect(JSON.stringify(out)).not.toContain('n1');
  });

  it('streams the example world to a visitor, as type and data', async () => {
    const { controller, scope } = make();
    jest.useFakeTimers();
    const first = firstValueFrom(
      controller
        .stream({ user, [SANDBOX_GUEST_REQUEST]: { visitor: true } } as never)
        .pipe(take(1)),
    );
    jest.advanceTimersByTime(30_000);
    const message = await first;
    jest.useRealTimers();
    expect(Object.keys(message).sort()).toEqual(['data', 'type']);
    expect(scope.scopeStream).not.toHaveBeenCalled();
  });

  it("streams the real changes through the caller's scope", () => {
    const { controller, scope } = make();
    controller.stream({ user } as never);
    expect(scope.scopeStream).toHaveBeenCalledWith(
      user,
      NEVER,
      expect.any(Function),
      false,
    );
    controller.stream({ user } as never, 'true');
    expect(scope.scopeStream).toHaveBeenLastCalledWith(
      user,
      NEVER,
      expect.any(Function),
      true,
    );
  });
});
