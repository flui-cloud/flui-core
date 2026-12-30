jest.mock('@kubernetes/client-node', () => ({}));
import { ClustersService } from './clusters.service';
import { HeldRoom } from '../../stacks/core/instance-room.core';
import { WhatIfAnswer } from '../scaling/engine/what-if.core';

const NO_ROOM = { cpu: 4000, memory: 6000 };
const FULL = { cpu: 3500, memory: 5300 };

function build(options: {
  driven: boolean;
  placement: WhatIfAnswer | null | Error;
  used?: object;
  held?: HeldRoom[];
}) {
  const engine = {
    whatIf: jest.fn(async () => {
      if (options.placement instanceof Error) throw options.placement;
      return options.placement;
    }),
  };
  const service = new ClustersService(
    {
      findOne: jest.fn().mockResolvedValue({ id: 'c1', provider: 'hetzner' }),
    } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { getKubeconfig: jest.fn().mockResolvedValue('kc') } as never,
    {} as never,
    {} as never,
    {
      getNodeAllocatable: jest.fn().mockResolvedValue(NO_ROOM),
      getPodResourceRequests: jest.fn().mockResolvedValue(options.used ?? FULL),
    } as never,
    {
      resolveFacts: jest.fn().mockResolvedValue({
        nodeProvisioning: true,
        driven: options.driven,
        hasSizeCatalog: true,
      }),
    } as never,
    { get: () => engine } as never,
    options.held && ({ on: async () => options.held } as never),
  );
  return { service, engine };
}

const answer = (over: Partial<WhatIfAnswer>): WhatIfAnswer => ({
  currency: 'EUR',
  verdict: 'nothing-hosts',
  sentence: 'It would wait.',
  node: null,
  groupId: 'g1',
  provision: 'automatic',
  shape: null,
  region: null,
  monthlyEur: null,
  why: null,
  largest: null,
  ...over,
});

describe('the capacity gate, when the free total is not enough', () => {
  it('promises a node only when the engine names the machine it would buy', async () => {
    const { service } = build({
      driven: true,
      placement: answer({
        verdict: 'buys',
        shape: 'cx33',
        region: 'fsn1',
        sentence: 'Flui would buy a cx33 in fsn1 (€8.49 a month).',
      }),
    });
    const check = await service.checkResourceAvailability('c1', 500, 6144);
    expect(check.canDeploy).toBe(true);
    expect(check.reason).toBe('autoscaling_pending');
    expect(check.reasonMessage).toContain('cx33 in fsn1');
    expect(check.placement?.shape).toBe('cx33');
  });

  it('does not promise a node an automatic group cannot buy', async () => {
    const { service } = build({
      driven: true,
      placement: answer({
        sentence:
          'It does not fit on the nodes already there, and no machine the group may buy that could take it can be had right now: it would wait for room.',
        why: 'cx33 is sold out in fsn1, nbg1 and hel1. cx23 is too small.',
      }),
    });
    const check = await service.checkResourceAvailability('c1', 500, 6144);
    expect(check.canDeploy).toBe(false);
    expect(check.reason).toBe('insufficient_resources');
    expect(check.reasonMessage).toContain('would wait for room');
    expect(check.placement?.why).toContain('sold out');
  });

  it('takes the node-by-node answer over the aggregate when a node does have room', async () => {
    const { service } = build({
      driven: false,
      placement: answer({ verdict: 'fits', node: 'worker-1' }),
    });
    const check = await service.checkResourceAvailability('c1', 100, 256);
    expect(check.canDeploy).toBe(true);
    expect(check.reason).toBeNull();
  });

  it('falls back to the actuation rule when scaling cannot be asked', async () => {
    const { service } = build({ driven: true, placement: new Error('down') });
    const check = await service.checkResourceAvailability('c1', 500, 6144);
    expect(check.canDeploy).toBe(true);
    expect(check.reason).toBe('autoscaling_pending');
    expect(check.placement).toBeNull();
  });
});

describe('the capacity gate, while a temporary instance is being prepared', () => {
  const used = {
    cpu: 100,
    memory: 1400,
    byNamespace: { 'i-shop-1': { cpu: 100, memory: 400 } },
  };
  const held = [
    {
      id: 'i1',
      namespace: 'i-shop-1',
      reserved: { cpuMillicores: 500, memoryMi: 2400 },
    },
  ];
  const fits = answer({ verdict: 'fits', node: 'worker-1' });

  it('keeps for it what it has not taken yet, and only that', async () => {
    const { service } = build({ driven: false, placement: null, used, held });
    const check = await service.checkResourceAvailability('c1', 100, 2000);
    expect(check).toMatchObject({
      canDeploy: true,
      available: { cpu: '3100m', memory: '2Gi' },
    });
    expect(
      await service.checkResourceAvailability('c1', 100, 2001),
    ).toMatchObject({ canDeploy: false, reason: 'insufficient_resources' });
  });

  it('does not refuse it the room it reserved itself', async () => {
    const { service } = build({ driven: false, placement: null, used, held });
    const check = await service.checkResourceAvailability(
      'c1',
      100,
      4000,
      1,
      null,
      'i1',
    );
    expect(check.canDeploy).toBe(true);
  });

  it('does not give it away because a server still looks free', async () => {
    const { service } = build({ driven: false, placement: fits, used, held });
    const roomy = await service.checkResourceAvailability('c1', 100, 2600);
    expect(roomy.canDeploy).toBe(true);
    const check = await service.checkResourceAvailability('c1', 100, 2700);
    expect(check.canDeploy).toBe(false);
    expect(check.reasonMessage).toContain('held for a temporary instance');
  });

  it('answers as before when there is none', async () => {
    const asked = [[100, 2000] as const, [100, 6144] as const];
    for (const [cpu, memory] of asked) {
      const without = build({ driven: false, placement: fits, used });
      const none = build({ driven: false, placement: fits, used, held: [] });
      expect(
        await none.service.checkResourceAvailability('c1', cpu, memory),
      ).toEqual(
        await without.service.checkResourceAvailability('c1', cpu, memory),
      );
    }
  });

  it('does not refuse for it what a full cluster would take, where servers are added', async () => {
    const taken = { cpu: 3900, memory: 5900, byNamespace: {} };
    const buys = answer({ verdict: 'buys', shape: 'cx33' });
    const full = build({ driven: true, placement: buys, used: taken });
    const kept = build({ driven: true, placement: fits, used, held });
    for (const { service } of [full, kept]) {
      expect(
        await service.checkResourceAvailability('c1', 100, 2700),
      ).toMatchObject({ canDeploy: true, reason: 'autoscaling_pending' });
    }
    const check = await kept.service.checkResourceAvailability('c1', 100, 2700);
    expect(check.reasonMessage).toContain('held for a temporary instance');
    expect(check.placement).toBeNull();
  });

  it('says that the room is held, whatever scaling knew, when that is all that is missing', async () => {
    for (const placement of [fits, null, new Error('down')]) {
      const { service } = build({ driven: false, placement, used, held });
      const check = await service.checkResourceAvailability('c1', 100, 2700);
      expect(check).toMatchObject({
        canDeploy: false,
        reason: 'insufficient_resources',
        placement: null,
        heldForInstances: { cpu: '400m', memory: '2Gi' },
      });
      expect(check.reasonMessage).toContain('held for a temporary instance');
      const larger = await service.checkResourceAvailability('c1', 100, 9000);
      if (placement !== fits) {
        expect(larger.reasonMessage).not.toContain('held for');
      }
    }
  });
});

describe('the capacity gate, with containers that wait to start', () => {
  const waiting = { 'p-shop': { cpu: 0, memory: 2000 } };
  const used = { cpu: 100, memory: 1000, byNamespace: {}, waiting };
  const ask = async (memory: number, more: object = {}) => {
    const { service } = build({
      driven: false,
      placement: null,
      used,
      ...more,
    });
    return service.checkResourceAvailability('c1', 100, memory);
  };

  it('warns when they would take the room, and answers as before', async () => {
    const without = { ...used, waiting: {} };
    for (const memory of [2400, 2401, 4400, 4401]) {
      const { warning, ...answered } = await ask(memory);
      const { warning: none, ...before } = await ask(memory, { used: without });
      expect(answered).toEqual(before);
      expect(none).toBeNull();
      const warned = memory > 2400 && answered.canDeploy;
      expect(warning).toEqual(
        warned ? expect.stringContaining('2Gi of memory') : null,
      );
    }
  });

  it('does not count again those of an instance whose room is held', async () => {
    const held = [
      {
        id: 'i1',
        namespace: 'p-shop',
        reserved: { cpuMillicores: 0, memoryMi: 2000 },
      },
    ];
    expect((await ask(2400, { held })).warning).toBeNull();
  });
});
