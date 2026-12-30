jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jose', () => ({}));

import { ClusterStatus } from '../entities/cluster.entity';
import { ClusterOrchestrationService } from './cluster-orchestration.service';

const SAID = [
  '[2026-01-01 10:00:00] ERROR: K3s v1.34.1+k3s1 could not be downloaded and verified',
  '[Bootstrap] ERROR: k3s-master-init.sh execution failed',
].join('\n');

type Creation = {
  finishMaster(c: unknown, n: unknown, op: string): Promise<unknown>;
  createWorkerNodes(c: unknown, count: number, op: string): Promise<unknown>;
  awaitJoin(
    c: unknown,
    n: unknown,
    role: 'server' | 'agent',
    op: string,
    options: Record<string, unknown>,
  ): Promise<unknown>;
};

describe('a server whose install ended in error while its cluster is created', () => {
  let now: number;
  let clock: jest.SpyInstance;
  beforeEach(() => {
    now = 1_000_000;
    clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
  });
  afterEach(() => clock.mockRestore());

  const minutes = () => (now - 1_000_000) / 60_000;

  function build({
    provider = 'hetzner',
    status = ClusterStatus.CREATING,
    checks = [] as string[],
    kubeconfigAfter = Infinity,
    joinsAfter = Infinity,
  } = {}) {
    const cluster = {
      id: 'c-1',
      name: 'wl',
      provider,
      clusterType: 'workload',
      kubeconfigEncrypted: 'x',
    };
    const node = {
      id: 'n-1',
      serverName: 'wl-master',
      ipAddress: '203.0.113.2',
      status: 'joining',
    };
    const resumed: string[] = [];
    let reads = 0;
    let readyReads = 0;
    const execOnNode = jest.fn(
      async (_host: string, _access: unknown, command: string) => {
        if (command.startsWith('cat /etc/rancher')) {
          if (++reads > kubeconfigAfter) return 'apiVersion: v1';
          throw new Error('No such file or directory');
        }
        if (command.includes('systemd-run')) {
          const answer = checks.shift() ?? 'install-goes-on';
          resumed.push(answer);
          return answer;
        }
        return '';
      },
    );
    const messages: string[] = [];
    const service = Object.create(
      ClusterOrchestrationService.prototype,
    ) as Creation;
    const clusterRepository = {
      findOne: jest.fn(async () => ({ ...cluster, status })),
      save: jest.fn(),
    };
    const nodeRepository = { save: jest.fn() };
    Object.assign(service, {
      logger: {
        log: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        debug: jest.fn(),
      },
      sleep: jest.fn(async (ms: number) => {
        now += ms;
      }),
      execOnNode,
      nodeCredentials: () => async () => ({ privateKey: 'k' }),
      nodeSshHost: () => '203.0.113.2',
      resolveKubeconfigServerIp: async () => '10.0.0.2',
      updateOperationProgress: async (
        _op: string,
        _progress: number,
        message: string,
      ) => {
        messages.push(message);
      },
      installLogService: {
        getOffset: async () => ({ byteOffset: 0, truncated: false }),
        appendChunk: jest.fn(),
      },
      providerFactory: { getSupportedProviders: () => [] },
      encryptionService: {
        encrypt: (s: string) => s,
        decrypt: (s: string) => s,
      },
      kubernetesService: {
        getKubeClient: () => ({
          coreApi: {
            readNode: async () => ({
              status: {
                conditions: [
                  {
                    type: 'Ready',
                    status: ++readyReads > joinsAfter ? 'True' : 'False',
                  },
                ],
              },
            }),
          },
        }),
      },
      cleanupK3sNodeArtifacts: jest.fn(),
      clusterRepository,
      nodeRepository,
      byosMasterInstall: { forget: jest.fn() },
    });
    return {
      service,
      cluster,
      node,
      resumed,
      messages,
      execOnNode,
      clusterRepository,
      nodeRepository,
    };
  }

  describe('the first server', () => {
    it('is installed again in place, and the creation goes on once K3s is up', async () => {
      const { service, cluster, node, messages } = build({
        checks: ['install-goes-on', `${SAID}\ninstall-restarted 2`],
        kubeconfigAfter: 5,
      });

      await service.finishMaster(cluster, node, 'op-1');

      expect(node.status).toBe('ready');
      expect(
        messages.filter((m) =>
          m.includes('K3s v1.34.1+k3s1 could not be downloaded and verified'),
        ).length,
      ).toBeGreaterThan(0);
      expect(messages.join('\n')).toContain('attempt 2 of 3');
    });

    it('fails with the server’s own sentence once it may not be installed again, without waiting', async () => {
      const { service, cluster, node } = build({
        checks: [`${SAID}\ninstall-given-up 3`],
      });

      await expect(service.finishMaster(cluster, node, 'op-1')).rejects.toThrow(
        'wl-master stopped installing after 3 attempts: K3s v1.34.1+k3s1 could not be downloaded and verified',
      );
      expect(minutes()).toBeLessThan(1);
    });

    it('fails the same way when K3s is there but did not start', async () => {
      const { service, cluster, node } = build({
        checks: [
          '[2026-01-01 10:00:00] ERROR: Failed to install K3s\ninstall-has-k3s',
        ],
      });

      await expect(service.finishMaster(cluster, node, 'op-1')).rejects.toThrow(
        'wl-master stopped installing: Failed to install K3s',
      );
      expect(minutes()).toBeLessThan(1);
    });

    it('is not installed again for a cluster being deleted: the creation stops', async () => {
      const { service, cluster, node, resumed } = build({
        status: ClusterStatus.DELETING,
        checks: [`${SAID}\ninstall-restarted 2`],
      });

      await expect(service.finishMaster(cluster, node, 'op-1')).rejects.toThrow(
        'The cluster is being deleted',
      );
      expect(resumed).toEqual([]);
    });

    it('waits as before when nothing is wrong or the server cannot be asked', async () => {
      const { service, cluster, node, execOnNode } = build({
        kubeconfigAfter: 3,
      });
      const answer = execOnNode.getMockImplementation()!;
      execOnNode.mockImplementation(async (host, access, command) => {
        if (command.includes('systemd-run')) throw new Error('ECONNREFUSED');
        return answer(host, access, command);
      });

      await service.finishMaster(cluster, node, 'op-1');

      expect(node.status).toBe('ready');
    });

    it('is never installed again on a server of the person’s own', async () => {
      const { service, cluster, node, resumed } = build({
        provider: 'byos',
        checks: [`${SAID}\ninstall-restarted 2`],
        kubeconfigAfter: 3,
      });

      await service.finishMaster(cluster, node, 'op-1');

      expect(resumed).toEqual([]);
    });
  });

  describe('workers made two at a time', () => {
    it('end together, so a creation tried again does not start beside one', async () => {
      const { service, cluster } = build();
      let settle = () => {};
      let ended = false;
      Object.assign(service, {
        nextWorkerIndex: async () => 1,
        createWorkerNode: jest
          .fn()
          .mockRejectedValueOnce(new Error('wl-worker-1 is lost'))
          .mockReturnValueOnce(
            new Promise<void>((resolve) => {
              settle = resolve;
            }),
          ),
      });

      const made = service
        .createWorkerNodes(
          { ...cluster, masterIpAddress: '203.0.113.2' },
          2,
          'op-1',
        )
        .finally(() => {
          ended = true;
        });
      made.catch(() => undefined);
      await new Promise((resolve) => setImmediate(resolve));
      expect(ended).toBe(false);

      settle();
      await expect(made).rejects.toThrow('wl-worker-1 is lost');
    });
  });

  describe('a server that joins', () => {
    it('is installed again in place, with the whole time to join from then', async () => {
      const checks = Array.from({ length: 40 }, () => 'install-goes-on');
      checks.push(`${SAID}\ninstall-restarted 2`);
      const { service, cluster, node } = build({ checks, joinsAfter: 70 });
      const onRestart = jest.fn();

      await service.awaitJoin(cluster, node, 'agent', 'op-1', { onRestart });

      expect(node.status).toBe('ready');
      expect(onRestart).toHaveBeenCalledTimes(1);
      expect(minutes()).toBeGreaterThan(8);
    });

    it('fails with the server’s own sentence once it may not be installed again', async () => {
      const { service, cluster, node } = build({
        checks: [`${SAID}\ninstall-given-up 3`],
      });

      await expect(
        service.awaitJoin(cluster, node, 'agent', 'op-1', {}),
      ).rejects.toThrow('could not be downloaded and verified');
      expect(minutes()).toBeLessThan(1);
    });

    it('may still join after K3s was installed, and says what the server said if it does not', async () => {
      const late = build({
        checks: [`${SAID}\ninstall-has-k3s`],
        joinsAfter: 4,
      });
      await late.service.awaitJoin(late.cluster, late.node, 'agent', 'o', {});
      expect(late.node.status).toBe('ready');

      const never = build({
        checks: Array.from({ length: 60 }, () => `${SAID}\ninstall-has-k3s`),
      });
      await expect(
        never.service.awaitJoin(never.cluster, never.node, 'agent', 'o', {}),
      ).rejects.toThrow(
        /did not become Ready.*could not be downloaded and verified/,
      );
    });

    it('is waited for twenty-five minutes at most, installs run again included', async () => {
      const again = `${SAID}\ninstall-restarted 2`;
      const { service, cluster, node } = build({
        checks: Array.from({ length: 400 }, (_, i) =>
          i % 30 === 29 ? again : 'install-goes-on',
        ),
      });

      await expect(
        service.awaitJoin(cluster, node, 'agent', 'op-1', {}),
      ).rejects.toThrow('did not become Ready within 1500s');
      expect(minutes()).toBe(25);
    });

    it('is not lost to one failed read of the database', async () => {
      const { service, cluster, node, clusterRepository } = build({
        joinsAfter: 3,
      });
      clusterRepository.findOne.mockRejectedValueOnce(
        new Error('Connection terminated unexpectedly'),
      );

      await service.awaitJoin(cluster, node, 'agent', 'op-1', {});

      expect(node.status).toBe('ready');
    });

    it('leaves its row to the deletion that stopped its creation', async () => {
      const { service, cluster, node, nodeRepository } = build({
        status: ClusterStatus.DELETING,
      });

      await expect(
        service.awaitJoin(cluster, node, 'agent', 'op-1', {}),
      ).rejects.toThrow('The cluster is being deleted');
      expect(node.status).toBe('joining');
      expect(nodeRepository.save).not.toHaveBeenCalled();
    });

    it('is not started again on the way out of a timeout', async () => {
      const checks = Array.from({ length: 48 }, () => 'install-goes-on');
      checks.push(`${SAID}\ninstall-restarted 2`);
      const { service, cluster, node, resumed } = build({ checks });

      await expect(
        service.awaitJoin(cluster, node, 'agent', 'op-1', {}),
      ).rejects.toThrow('did not become Ready');
      expect(resumed).not.toContain(`${SAID}\ninstall-restarted 2`);
    });
  });
});
