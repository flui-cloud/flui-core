import { execFileSync } from 'node:child_process';
import type * as k8s from '@kubernetes/client-node';
import {
  K3sRole,
  MEMORY_RECIPE_SHELL,
  memoryRecipe,
  memoryRequestedByNode,
  protectionCheck,
} from './memory-protection.core';

const runShell = (script: string): string =>
  execFileSync('sh', ['-c', `${MEMORY_RECIPE_SHELL}\n${script}`], {
    encoding: 'utf8',
  });

describe('memory protection recipe', () => {
  it('gives a 12 GB server exactly what held K3s up under pressure', () => {
    expect(memoryRecipe('server', 11960)).toEqual({
      systemReservedMi: 768,
      kubeReservedMi: 2048,
      evictionHardMi: 1024,
      evictionSoftMi: 2048,
    });
  });

  it('keeps less on a small node, and less still on an agent', () => {
    const server = memoryRecipe('server', 3819);
    const agent = memoryRecipe('agent', 3819);
    expect(server).toEqual({
      systemReservedMi: 512,
      kubeReservedMi: 1024,
      evictionHardMi: 200,
      evictionSoftMi: 300,
    });
    expect(agent.kubeReservedMi).toBe(512);
  });

  it('starts evicting later only below 6 GiB, and always before the hard limit', () => {
    const soft = (mi: number) => memoryRecipe('server', mi).evictionSoftMi;
    expect([1900, 3819, 5900].map(soft)).toEqual([300, 300, 300]);
    expect([7900, 11960, 32000].map(soft)).toEqual([1408, 2048, 2048]);
    for (const mi of [1900, 3819, 5900, 6144, 7900]) {
      expect(soft(mi)).toBeGreaterThan(
        memoryRecipe('server', mi).evictionHardMi,
      );
    }
  });

  it.each<[K3sRole, number]>([
    ['server', 1900],
    ['server', 3819],
    ['agent', 3819],
    ['server', 5900],
    ['server', 6144],
    ['server', 7900],
    ['agent', 7900],
    ['server', 11960],
    ['agent', 11960],
    ['server', 15900],
    ['server', 32000],
    ['agent', 64000],
  ])(
    'works out the same numbers on the node: %s with %i MiB',
    (role, total) => {
      const [system, kube, hard, soft] = runShell(
        `flui_memory_recipe ${role} ${total}; echo "$system $kube $hard $soft"`,
      )
        .trim()
        .split(' ')
        .map(Number);
      expect({
        systemReservedMi: system,
        kubeReservedMi: kube,
        evictionHardMi: hard,
        evictionSoftMi: soft,
      }).toEqual(memoryRecipe(role, total));
    },
  );

  it('writes the kubelet arguments K3s reads at start', () => {
    expect(runShell('flui_memory_config server 11960')).toBe(
      [
        '# Written by Flui: memory and threads kept for the system and K3s, and where pods start to be evicted.',
        'kubelet-arg+:',
        '  - "system-reserved=memory=768Mi,pid=2048"',
        '  - "kube-reserved=memory=2048Mi,pid=4096"',
        '  - "eviction-hard=memory.available<1024Mi,nodefs.available<5%,imagefs.available<5%"',
        '  - "eviction-soft=memory.available<2048Mi"',
        '  - "eviction-soft-grace-period=memory.available=10s"',
        '  - "eviction-max-pod-grace-period=30"',
        '  - "pod-max-pids=4096"',
        '',
      ].join('\n'),
    );
  });
});

describe('protectionCheck', () => {
  const gi = 1024 ** 3;

  it('fits while the pods reserve no more than the recipe leaves them', () => {
    const check = protectionCheck({
      role: 'server',
      capacityMemory: '12247540Ki',
      requestedBytes: 4 * gi,
    });
    expect(check.fits).toBe(true);
    expect(check.allocatableMi).toBe(11960 - 768 - 2048 - 1024);
  });

  it('waits on a node whose pods already reserve more than that', () => {
    const check = protectionCheck({
      role: 'server',
      capacityMemory: '3910656Ki',
      requestedBytes: 2.5 * gi,
    });
    expect(check.fits).toBe(false);
    expect(check.requestedMi).toBe(2560);
  });

  it('never fits a node whose memory it cannot read', () => {
    expect(
      protectionCheck({
        role: 'agent',
        capacityMemory: undefined,
        requestedBytes: 0,
      }).fits,
    ).toBe(false);
  });
});

describe('memoryRequestedByNode', () => {
  const pod = (
    node: string,
    containers: string[],
    init: string[] = [],
    phase = 'Running',
  ): k8s.V1Pod => ({
    spec: {
      nodeName: node,
      containers: containers.map((memory, i) => ({
        name: `c${i}`,
        resources: { requests: { memory } },
      })),
      initContainers: init.map((memory, i) => ({
        name: `i${i}`,
        resources: { requests: { memory } },
      })),
    },
    status: { phase },
  });

  it('adds the containers of each pod, or its largest init container when that is more', () => {
    const out = memoryRequestedByNode([
      pod('a', ['256Mi', '128Mi']),
      pod('a', ['64Mi'], ['512Mi']),
      pod('b', ['1Gi']),
    ]);
    expect(out.get('a')).toBe((256 + 128 + 512) * 1024 ** 2);
    expect(out.get('b')).toBe(1024 ** 3);
  });

  it('counts nothing for finished or unplaced pods', () => {
    const out = memoryRequestedByNode([
      pod('a', ['1Gi'], [], 'Succeeded'),
      pod('a', ['1Gi'], [], 'Failed'),
      { spec: { containers: [] }, status: { phase: 'Pending' } },
    ]);
    expect(out.size).toBe(0);
  });
});
