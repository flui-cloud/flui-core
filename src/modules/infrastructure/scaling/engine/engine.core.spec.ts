import { CatalogueReading, unreadCatalogue } from '../catalogue/catalogue.core';
import {
  alarmBlock,
  whyEachMachine,
  everyCandidate,
  LadderCapability,
  LadderInput,
  ShapeFact,
  evaluateShape,
  evaluateStandingOrder,
  fleetOf,
  listMonthlyOf,
  preferredShape,
  pricePhrase,
  reasonsOf,
  requirementLine,
  walkLadder,
} from './engine.core';

const HETZNER: LadderCapability = {
  canProvision: true,
  hasCatalogue: true,
  billing: 'hourly',
};
const CONTABO: LadderCapability = {
  canProvision: false,
  hasCatalogue: true,
  billing: 'monthly',
};
const BYOS: LadderCapability = {
  canProvision: false,
  hasCatalogue: false,
  billing: 'none',
};

const shape = (over: Partial<ShapeFact> & { shape: string }): ShapeFact => ({
  cores: 4,
  memoryMi: 8192,
  deprecated: false,
  supportsHourlyBilling: true,
  prices: [{ region: 'fsn1', hourlyEur: 0.0074, monthlyEur: 5.4 }],
  // Null by default: most fixtures are about the ladder, not about who says a
  // shape is up, and null means "the provider did not say".
  availability: null,
  ...over,
});

const CX32 = shape({ shape: 'cx32' });
const CX22 = shape({
  shape: 'cx22',
  cores: 2,
  memoryMi: 4096,
  prices: [{ region: 'fsn1', hourlyEur: 0.004, monthlyEur: 3.2 }],
});
const CPX41 = shape({
  shape: 'cpx41',
  cores: 8,
  memoryMi: 16384,
  prices: [
    { region: 'fsn1', hourlyEur: 0.03, monthlyEur: 20 },
    { region: 'hel1', hourlyEur: 0.028, monthlyEur: 19 },
  ],
});

const input = (over: Partial<LadderInput> = {}): LadderInput => ({
  group: {
    provider: 'hetzner',
    regions: ['fsn1', 'hel1'],
    shapes: ['cx32', 'cpx41'],
    strategy: 'closest',
    hourlyBillingOnly: false,
    maxMonthlyCost: null,
    requirement: null,
    capability: HETZNER,
    ...(over.group ?? {}),
  },
  clusterRegion: 'fsn1',
  reachableRegions: null,
  ceiling: 5,
  fleet: {
    nodes: 2,
    shapes: ['cx32', 'cx32'],
    regions: ['fsn1', 'fsn1'],
    committedMonthlyEur: 10.8,
    unpricedNodes: 0,
  },
  demand: { name: 'flui-apps/checkout', cpuMillicores: 500, memoryMi: 4096 },
  shapes: { shapes: [CX32, CX22, CPX41], read: true },
  catalogue: unreadCatalogue('hetzner', 'unreachable'),
  ...over,
});

const reading = (
  shapes: CatalogueReading['shapes'],
  ageSeconds: number | null = 12,
): CatalogueReading => ({
  provider: 'hetzner',
  state: 'read',
  shapes,
  ageSeconds,
  stale: false,
});

describe('spreading the fleet across regions', () => {
  const everywhere = shape({
    shape: 'cax11',
    prices: ['fsn1', 'nbg1', 'hel1'].map((region) => ({
      region,
      hourlyEur: 0.0096,
      monthlyEur: 5.99,
    })),
  });
  const across = (strategy: 'spread' | 'uniform', regions: string[]) =>
    walkLadder(
      input({
        group: {
          provider: 'hetzner',
          regions: ['fsn1', 'nbg1', 'hel1'],
          shapes: ['cax11'],
          strategy,
          hourlyBillingOnly: false,
          maxMonthlyCost: null,
          requirement: null,
          capability: HETZNER,
        },
        shapes: { shapes: [everywhere], read: true },
        fleet: {
          nodes: regions.length,
          shapes: regions.map(() => 'cax11'),
          regions,
          committedMonthlyEur: 0,
          unpricedNodes: 0,
        },
      }),
    ).chosen?.region;

  it('buys each node in the region that holds the fewest, the declared order breaking ties', () => {
    expect(across('spread', ['fsn1'])).toBe('nbg1');
    expect(across('spread', ['fsn1', 'nbg1'])).toBe('hel1');
    expect(across('spread', ['fsn1', 'nbg1', 'hel1'])).toBe('fsn1');
  });

  it('stays home with any other strategy, which is why spreading needs its own', () => {
    expect(across('uniform', ['fsn1'])).toBe('fsn1');
    expect(across('uniform', ['fsn1', 'nbg1'])).toBe('fsn1');
  });

  it('counts the nodes of each region the fleet already has', () => {
    expect(
      fleetOf([{ region: 'fsn1' }, { region: 'nbg1' }, { region: null }], {
        nodes: 0,
        shape: null,
      }).regions,
    ).toEqual(['fsn1', 'nbg1']);
  });
});

describe('the urgency ladder', () => {
  /**
   * The fence has to hold on both paths. A group that names no region means
   * "anywhere on offer", and anywhere on offer includes regions whose network
   * this cluster has never been able to reach — a machine bought there would be
   * paid for and would never join.
   */
  it('will not reach a region the cluster\u2019s network cannot, even unnamed', () => {
    const onlyFarAway = shape({
      shape: 'cx32',
      prices: [{ region: 'ash', hourlyEur: 0.001, monthlyEur: 0.73 }],
    });
    const group = {
      provider: 'hetzner',
      regions: [],
      shapes: ['cx32'],
      strategy: 'closest' as const,
      hourlyBillingOnly: false,
      maxMonthlyCost: null,
      requirement: null,
      capability: HETZNER,
    };

    const fenced = walkLadder(
      input({
        group,
        reachableRegions: ['fsn1', 'nbg1'],
        shapes: { shapes: [onlyFarAway], read: true },
      }),
    );
    expect(fenced.chosen).toBeNull();
    expect(fenced.rungs.map((rung) => rung.region)).not.toContain('ash');

    // The same ladder with nothing to fence it buys there, which is what makes
    // the assertion above worth writing.
    const open = walkLadder(
      input({
        group,
        reachableRegions: null,
        shapes: { shapes: [onlyFarAway], read: true },
      }),
    );
    expect(open.chosen?.region).toBe('ash');
  });

  it('stops at the first rung that would work', () => {
    const result = walkLadder(input());

    expect(result.chosen).toMatchObject({
      step: 1,
      shape: 'cx32',
      region: 'fsn1',
      outcome: 'would-buy',
    });
    expect(result.rungs).toHaveLength(1);
    expect(result.asks).toBeNull();
  });

  it('falls to another region when the preferred shape is down at home', () => {
    const result = walkLadder(
      input({
        group: {
          provider: 'hetzner',
          regions: ['fsn1', 'hel1'],
          shapes: ['cpx41'],
          strategy: 'closest',
          hourlyBillingOnly: false,
          maxMonthlyCost: null,
          requirement: null,
          capability: HETZNER,
        },
        catalogue: reading([
          {
            shape: 'cpx41',
            state: 'sold-out',
            everywhere: false,
            upIn: ['hel1'],
            downIn: ['fsn1'],
          },
        ]),
      }),
    );

    // A pod is waiting, and the only thing saying fsn1 is out is a cached
    // reading from a service outside this installation. It informs the
    // ordering; it does not walk urgency past a rung it could have taken.
    expect(result.chosen).toMatchObject({ step: 1, region: 'fsn1' });
  });

  it('falls to another region when the PROVIDER says the shape is out at home', () => {
    const result = walkLadder(
      input({
        group: {
          provider: 'hetzner',
          regions: ['fsn1', 'hel1'],
          shapes: ['cpx41'],
          strategy: 'closest',
          hourlyBillingOnly: false,
          maxMonthlyCost: null,
          requirement: null,
          capability: HETZNER,
        },
        shapes: {
          read: true,
          shapes: [
            shape({
              shape: 'cpx41',
              prices: [
                { region: 'fsn1', hourlyEur: 0.0074, monthlyEur: 5.4 },
                { region: 'hel1', hourlyEur: 0.0074, monthlyEur: 5.4 },
              ],
              availability: [
                { region: 'fsn1', up: false },
                { region: 'hel1', up: true },
              ],
            }),
          ],
        },
      }),
    );

    // The provider's own word is authenticated and live, and it settles it.
    expect(result.rungs[0]).toMatchObject({
      outcome: 'unavailable',
      region: 'fsn1',
    });
    expect(result.rungs[0].note).toContain('hetzner reports');
    expect(result.chosen).toMatchObject({ step: 2, region: 'hel1' });
  });

  it('walks past a shape that cannot hold the pending request', () => {
    const result = walkLadder(
      input({
        group: {
          provider: 'hetzner',
          regions: ['fsn1'],
          shapes: ['cx22', 'cx32'],
          strategy: 'cheapest',
          hourlyBillingOnly: false,
          maxMonthlyCost: null,
          requirement: null,
          capability: HETZNER,
        },
        demand: {
          name: 'flui-apps/checkout',
          cpuMillicores: 500,
          memoryMi: 4096,
        },
      }),
    );

    // Cheapest never promotes a shape that does not fit: fitting is the filter,
    // not a preference.
    expect(result.rungs[0]).toMatchObject({
      shape: 'cx22',
      outcome: 'does-not-fit',
    });
    expect(result.rungs[0].note).toContain('3584Mi');
    expect(result.chosen).toMatchObject({ step: 3, shape: 'cx32' });
  });

  it('declines a shape that would take the fleet past its monthly ceiling', () => {
    const result = walkLadder(
      input({
        group: {
          provider: 'hetzner',
          regions: ['fsn1'],
          shapes: ['cpx41'],
          strategy: 'cheapest',
          hourlyBillingOnly: false,
          maxMonthlyCost: 25,
          requirement: null,
          capability: HETZNER,
        },
      }),
    );

    expect(result.rungs[0]).toMatchObject({ outcome: 'over-budget' });
    expect(result.rungs[0].note).toContain('ceiling of €25');
    expect(result.chosen).toBeNull();
  });

  it('does not let a shape without a price past the ceiling', () => {
    const base = input({});
    const result = walkLadder({
      ...base,
      group: { ...base.group, shapes: ['cpx41'], maxMonthlyCost: 1000 },
      shapes: {
        ...base.shapes,
        shapes: base.shapes.shapes.map((shape) => ({
          ...shape,
          prices: shape.prices.map((price) => ({
            ...price,
            hourlyEur: null,
            monthlyEur: null,
          })),
        })),
      },
    });

    expect(result.rungs[0]).toMatchObject({ outcome: 'over-budget' });
    expect(result.rungs[0].note).toContain('cannot be read');
    expect(result.chosen).toBeNull();
  });

  it('blames the missing create API, not the hourly limit, where nothing can be bought anyway', () => {
    const result = walkLadder(
      input({
        group: {
          provider: 'contabo',
          regions: ['eu'],
          shapes: ['vps-m'],
          strategy: 'cheapest',
          hourlyBillingOnly: true,
          maxMonthlyCost: null,
          requirement: null,
          capability: CONTABO,
        },
        clusterRegion: 'eu',
        shapes: { shapes: [], read: false },
        catalogue: unreadCatalogue('contabo', 'not-covered'),
      }),
    );

    expect(result.rungs[0].note).not.toContain('hourly billing only');
    expect(result.chosen).toBeNull();
  });

  it('refuses a monthly-commitment shape by limit even where the provider bills hourly', () => {
    const result = walkLadder(
      input({
        group: {
          provider: 'hetzner',
          regions: ['fsn1'],
          shapes: ['ccx13'],
          strategy: 'cheapest',
          hourlyBillingOnly: true,
          maxMonthlyCost: null,
          requirement: null,
          capability: HETZNER,
        },
        shapes: {
          shapes: [shape({ shape: 'ccx13', supportsHourlyBilling: false })],
          read: true,
        },
      }),
    );

    expect(result.rungs[0]).toMatchObject({
      shape: 'ccx13',
      outcome: 'refused-by-limit',
    });
    expect(result.rungs[0].note).toContain('monthly commitment');
  });

  it('refuses by limit once the fleet stands at the ceiling of the force', () => {
    const result = walkLadder(
      input({
        ceiling: 2,
        fleet: {
          nodes: 2,
          shapes: ['cx32', 'cx32'],
          regions: ['fsn1', 'fsn1'],
          committedMonthlyEur: 10.8,
          unpricedNodes: 0,
        },
      }),
    );

    expect(result.rungs[0]).toMatchObject({ outcome: 'refused-by-limit' });
    expect(result.rungs[0].note).toContain('may not go past 2');
    expect(result.asks).toContain('raise its spending ceiling');
  });
});

describe('the three capability cases', () => {
  it('would buy where Flui can create a server', () => {
    const result = walkLadder(input());

    expect(result.chosen?.outcome).toBe('would-buy');
    expect(result.asks).toBeNull();
  });

  it('names a shape and a price in the alarm where there is a catalogue and no create API', () => {
    const result = walkLadder(
      input({
        group: {
          provider: 'contabo',
          regions: ['fsn1'],
          shapes: ['cx32'],
          strategy: 'cheapest',
          hourlyBillingOnly: false,
          maxMonthlyCost: null,
          requirement: null,
          capability: CONTABO,
        },
      }),
    );

    expect(result.chosen).toBeNull();
    expect(result.rungs[0].outcome).toBe('alert');
    expect(result.asks).toContain('cx32');
    expect(result.asks).toContain('0.0074');
    expect(result.asks).toContain('flui node connect');
    expect(result.asks).toContain('cannot create a server on contabo');
  });

  it('asks for what a machine has to hold where no catalogue publishes a shape', () => {
    const result = walkLadder(
      input({
        group: {
          provider: 'byos',
          regions: [],
          shapes: [],
          strategy: 'uniform',
          hourlyBillingOnly: false,
          maxMonthlyCost: null,
          requirement: { cpu: '2', memory: '8Gi' },
          capability: BYOS,
        },
        clusterRegion: 'own',
        demand: null,
        shapes: { shapes: [], read: false },
        catalogue: unreadCatalogue('byos', 'no-market'),
      }),
    );

    expect(result.chosen).toBeNull();
    expect(result.rungs.every((rung) => rung.shape === null)).toBe(true);
    expect(result.rungs[0].note).toContain('publishes no catalogue');
    // A bare number is a count, not a quantity: "2 of CPU" is not English.
    expect(result.asks).toContain('2 CPU and 8Gi of memory');
    expect(result.asks).toContain('flui node connect');
  });

  it('carries the pending request into the alarm where one is waiting on BYOS', () => {
    const result = walkLadder(
      input({
        group: {
          provider: 'byos',
          regions: [],
          shapes: [],
          strategy: 'uniform',
          hourlyBillingOnly: false,
          maxMonthlyCost: null,
          requirement: { cpu: '2', memory: '8Gi' },
          capability: BYOS,
        },
        clusterRegion: 'own',
        shapes: { shapes: [], read: false },
        catalogue: unreadCatalogue('byos', 'no-market'),
      }),
    );

    expect(result.asks).toContain('500m of CPU and 4096Mi of memory');
  });

  it('walks one rung, not four identical ones, where no shape can be named at all', () => {
    const result = walkLadder({
      group: {
        provider: 'byos',
        regions: [],
        shapes: [],
        strategy: 'uniform',
        hourlyBillingOnly: false,
        maxMonthlyCost: null,
        requirement: { cpu: '4', memory: '8Gi' },
        capability: {
          canProvision: false,
          hasCatalogue: false,
          billing: 'none',
        },
      },
      clusterRegion: 'byos',
      ceiling: 3,
      fleet: { nodes: 1, shapes: [], committedMonthlyEur: 0, unpricedNodes: 1 },
      demand: null,
      shapes: { shapes: [], read: false },
      catalogue: unreadCatalogue('byos', 'no-market'),
    } as never);

    // One rung that could not name a shape, then the alarm. Four copies of the
    // same sentence read as four things tried.
    expect(result.rungs).toHaveLength(2);
    expect(result.rungs[1].outcome).toBe('alert');
    // And the alarm's own sentence is not folded back into the reasons.
    expect(reasonsOf(result.rungs)).not.toContain('flui node connect');
  });

  it('keeps "of" where the requirement carries a unit, and drops it where it does not', () => {
    const withUnit = requirementLine({
      demand: null,
      group: { requirement: { cpu: '4000m', memory: '8Gi' } },
    } as never);
    const bare = requirementLine({
      demand: null,
      group: { requirement: { cpu: '4', memory: '8Gi' } },
    } as never);

    expect(withUnit).toBe('4000m of CPU and 8Gi of memory');
    expect(bare).toBe('4 CPU and 8Gi of memory');
  });
});

describe('the strategies, among the shapes that already fit', () => {
  const twoRegions = (strategy: 'cheapest' | 'closest' | 'roomiest') =>
    walkLadder(
      input({
        group: {
          provider: 'hetzner',
          regions: ['fsn1', 'hel1'],
          shapes: ['cx32', 'cpx41'],
          strategy,
          hourlyBillingOnly: false,
          maxMonthlyCost: null,
          requirement: null,
          capability: HETZNER,
        },
        // Only the third rung opens the choice to every shape.
        shapes: { shapes: [CX32, CPX41], read: true },
        demand: {
          name: 'flui-apps/checkout',
          cpuMillicores: 500,
          memoryMi: 12288,
        },
      }),
    );

  it('cheapest takes the lowest price among the shapes on the same rung', () => {
    const result = walkLadder(
      input({
        group: {
          provider: 'hetzner',
          regions: ['fsn1'],
          shapes: ['cx32', 'cpx41'],
          strategy: 'cheapest',
          hourlyBillingOnly: false,
          maxMonthlyCost: null,
          requirement: null,
          capability: HETZNER,
        },
        demand: {
          name: 'flui-apps/checkout',
          cpuMillicores: 500,
          memoryMi: 2048,
        },
      }),
    );

    expect(result.chosen).toMatchObject({ shape: 'cx32', region: 'fsn1' });
  });

  it('keeps the cluster’s region ahead of a lower price elsewhere, cheapest or not', () => {
    // The rungs are the urgency order and the strategy chooses inside one: a
    // cheaper region cannot pull a purchase off the rung that already works.
    const result = twoRegions('cheapest');
    expect(result.chosen).toMatchObject({ shape: 'cpx41', region: 'fsn1' });
  });

  it('closest stays in the cluster’s region even when another is cheaper', () => {
    const result = twoRegions('closest');
    expect(result.chosen).toMatchObject({ shape: 'cpx41', region: 'fsn1' });
  });

  it('uniform prefers the shape the fleet already is', () => {
    const uniform = input({
      group: {
        provider: 'hetzner',
        regions: ['fsn1'],
        shapes: ['cx32', 'cpx41'],
        strategy: 'uniform',
        hourlyBillingOnly: false,
        maxMonthlyCost: null,
        requirement: null,
        capability: HETZNER,
      },
      fleet: {
        nodes: 2,
        shapes: ['cpx41', 'cpx41'],
        regions: ['fsn1', 'fsn1'],
        committedMonthlyEur: 40,
        unpricedNodes: 0,
      },
    });

    expect(preferredShape(uniform)).toBe('cpx41');
    expect(walkLadder(uniform).chosen).toMatchObject({ shape: 'cpx41' });
  });
});

describe('one shape in one region, for a standing order', () => {
  it('says it would buy when the market has it', () => {
    expect(evaluateShape(input(), 'cx32', 'fsn1')).toMatchObject({
      outcome: 'would-buy',
      hourlyEur: 0.0074,
    });
  });

  it('says the catalogue reports it down, and how old that reading is', () => {
    const rung = evaluateShape(
      input({
        // Nothing is waiting: here the patient side may hold off on the outside
        // catalogue alone, because waiting is what it is for.
        demand: null,
        catalogue: reading(
          [
            {
              shape: 'cx32',
              state: 'sold-out',
              everywhere: false,
              upIn: [],
              downIn: ['fsn1'],
            },
          ],
          null,
        ),
      }),
      'cx32',
      'fsn1',
    );

    expect(rung.outcome).toBe('unavailable');
    expect(rung.note).toContain('age of that reading unknown');
  });
});

/**
 * The budget check is only sound in one direction: an unpriced node adds
 * nothing to the committed figure, so going over the ceiling is certain and
 * staying under it never was. The rung says which of the two it is.
 */
describe('what the ceiling could and could not prove', () => {
  const capped = (unpricedNodes: number, maxMonthlyCost: number | null) =>
    input({
      group: {
        provider: 'hetzner',
        regions: ['fsn1'],
        shapes: ['cx32'],
        strategy: 'cheapest',
        hourlyBillingOnly: false,
        maxMonthlyCost,
        requirement: null,
        capability: HETZNER,
      },
      fleet: {
        nodes: 2 + unpricedNodes,
        shapes: ['cx32', 'cx32'],
        regions: ['fsn1', 'fsn1'],
        committedMonthlyEur: 10.8,
        unpricedNodes,
      },
    });

  it('says the committed figure is a floor when part of the fleet has no price', () => {
    const rung = walkLadder(capped(1, 40)).chosen;

    expect(rung).toMatchObject({ outcome: 'would-buy' });
    expect(rung?.note).toContain('1 node(s) carry no price');
    expect(rung?.note).toContain('floor');
  });

  it('says nothing where every node carries a price', () => {
    expect(walkLadder(capped(0, 40)).chosen?.note).toBeUndefined();
  });

  it('says nothing where no ceiling was weighed at all', () => {
    expect(walkLadder(capped(1, null)).chosen?.note).toBeUndefined();
  });

  it('carries it onto a standing order, which meets the same ceiling', () => {
    const rung = evaluateShape(capped(2, 40), 'cx32', 'fsn1');
    expect(rung.note).toContain('2 node(s) carry no price');
  });
});

describe('the fleet a node table describes', () => {
  it('sums the priced nodes and counts the rest', () => {
    const fleet = fleetOf(
      [
        { serverType: 'cx32', hourlyPriceEur: 0.02 },
        { serverType: 'cx32', hourlyPriceEur: null },
        { serverType: null, hourlyPriceEur: 0.01 },
      ],
      { nodes: 9, shape: 'cx22' },
    );

    expect(fleet.nodes).toBe(3);
    expect(fleet.unpricedNodes).toBe(1);
    expect(fleet.committedMonthlyEur).toBeCloseTo(21.9, 5);
    expect(fleet.shapes).toEqual(['cx32', 'cx32']);
  });

  /** A fleet of zero is the one reading that is certainly wrong while a node runs. */
  it('falls back to the cluster’s own count, and prices none of it', () => {
    const fleet = fleetOf([], { nodes: 2, shape: 'cx22' });

    expect(fleet.nodes).toBe(2);
    expect(fleet.unpricedNodes).toBe(2);
    expect(fleet.committedMonthlyEur).toBe(0);
    expect(fleet.shapes).toEqual(['cx22', 'cx22']);
  });

  it('names no shape where the cluster records none', () => {
    expect(fleetOf([], { nodes: 2, shape: null }).shapes).toEqual([]);
  });
});

describe('a machine whose price the provider does not tell', () => {
  const unpriced = (up: boolean) =>
    input({
      group: { ...input().group, shapes: ['t3.medium'] },
      shapes: {
        shapes: [
          shape({
            shape: 't3.medium',
            cores: 4,
            memoryMi: 8192,
            prices: [],
            availability: [{ region: input().clusterRegion, up }],
          }),
        ],
        read: true,
      },
    });

  it('can be bought where it is on offer', () => {
    const region = input().clusterRegion;
    const [found] = everyCandidate(unpriced(true)).filter(
      (c) => c.region === region,
    );

    expect(found).toMatchObject({ outcome: 'would-buy', hourlyEur: null });
    expect(whyEachMachine(unpriced(true))).toBe('');
  });

  it('is said sold out only when the provider says so', () => {
    expect(whyEachMachine(unpriced(false))).toContain('sold out in');

    const elsewhere = unpriced(true);
    elsewhere.shapes.shapes[0].availability = [
      { region: 'somewhere-else', up: true },
    ];
    const line = whyEachMachine(elsewhere);
    expect(line).toContain('not offered in');
    expect(line).not.toContain('sold out');
  });
});

describe('why each machine was passed over', () => {
  /**
   * The ladder keeps one reason per step, the first choice's. With the first
   * choice sold out and the second too small, the alarm used to name only the
   * first.
   */
  it('names every machine on the list with its own reason', () => {
    const soldOut = shape({
      shape: 'cx33',
      cores: 4,
      memoryMi: 8192,
      prices: [
        { region: 'fsn1', hourlyEur: 0.0136, monthlyEur: 9.93 },
        { region: 'hel1', hourlyEur: 0.0136, monthlyEur: 9.93 },
      ],
      availability: [
        { region: 'fsn1', up: false },
        { region: 'hel1', up: false },
      ],
    });
    const small = shape({
      shape: 'cx23',
      cores: 2,
      memoryMi: 2048,
      prices: [
        { region: 'fsn1', hourlyEur: 0.0088, monthlyEur: 6.42 },
        { region: 'hel1', hourlyEur: 0.0088, monthlyEur: 6.42 },
      ],
    });

    const line = whyEachMachine(
      input({
        group: { ...input().group, shapes: ['cx33', 'cx23'] },
        shapes: { shapes: [soldOut, small], read: true },
      }),
    );

    expect(line).toContain('cx33 is sold out in fsn1 and hel1.');
    expect(line).toContain('cx23 is too small: it leaves');

    const grid = everyCandidate(
      input({
        group: { ...input().group, shapes: ['cx33', 'cx23'] },
        shapes: { shapes: [soldOut, small], read: true },
      }),
    );
    const cells = grid.map((c) => `${c.shape}@${c.region}:${c.outcome}`);
    expect(cells).toEqual(
      expect.arrayContaining([
        'cx33@fsn1:unavailable',
        'cx23@fsn1:does-not-fit',
      ]),
    );
    expect(new Set(grid.map((c) => c.shape))).toEqual(
      new Set(['cx33', 'cx23']),
    );
    expect(grid).toHaveLength(2 * new Set(grid.map((c) => c.region)).size);
  });

  it('says nothing about a machine that could be bought', () => {
    expect(whyEachMachine(input())).not.toContain('cpx41');
  });
});

describe('one monthly price everywhere', () => {
  const shapes = {
    read: true,
    shapes: [
      shape({
        shape: 'cx33',
        prices: [
          { region: 'fsn1', hourlyEur: 0.0136, monthlyEur: 8.49 },
          { region: 'hel1', hourlyEur: 0.0136, monthlyEur: 8.49 },
        ],
      }),
      shape({
        shape: 'cpx22',
        prices: [{ region: 'fsn1', hourlyEur: 0.0267, monthlyEur: 19.49 }],
      }),
    ],
  };

  it('commits the list monthly price, not the hourly rate over 730 hours', () => {
    const fleet = fleetOf(
      [
        { serverType: 'cx33', region: 'fsn1', hourlyPriceEur: 0.0136 },
        { serverType: 'cpx22', region: 'fsn1', hourlyPriceEur: 0.0267 },
      ],
      { nodes: 2, shape: null },
      shapes,
    );
    expect(fleet.committedMonthlyEur).toBeCloseTo(27.98, 2);
  });

  it('falls back to hourly × 730 only where no monthly price is published', () => {
    const fleet = fleetOf(
      [{ serverType: 'unknown', region: 'fsn1', hourlyPriceEur: 0.01 }],
      { nodes: 1, shape: null },
      shapes,
    );
    expect(fleet.committedMonthlyEur).toBeCloseTo(7.3, 5);
  });

  it('lets a purchase through that the list price keeps under the ceiling', () => {
    const ladder = walkLadder(
      input({
        group: {
          provider: 'hetzner',
          regions: ['fsn1'],
          shapes: ['cpx22'],
          strategy: 'closest',
          hourlyBillingOnly: false,
          maxMonthlyCost: 30,
          requirement: null,
          capability: HETZNER,
        },
        fleet: fleetOf(
          [{ serverType: 'cx33', region: 'fsn1', hourlyPriceEur: 0.0136 }],
          { nodes: 1, shape: null },
          shapes,
        ),
        demand: { name: 'app', cpuMillicores: 100, memoryMi: 1024 },
        shapes,
      }),
    );
    expect(ladder.chosen?.shape).toBe('cpx22');
  });

  it('says the monthly price the provider bills', () => {
    expect(
      pricePhrase(
        { shape: 'cx33', region: 'fsn1', hourlyEur: 0.0136 },
        shapes,
        'EUR',
      ),
    ).toBe(' at €0.0136/h, €8.49 a month');
    expect(listMonthlyOf(shapes, 'cx33', 'nbg1', 0.0136)).toBeCloseTo(9.928, 3);
  });
});

describe('the block an alarm names, and the ways out', () => {
  const demand = { name: 'app', cpuMillicores: 100, memoryMi: 6144 };

  it('names the spending ceiling and the smallest one that is enough', () => {
    const block = alarmBlock(
      input({
        demand,
        group: {
          provider: 'hetzner',
          regions: ['fsn1'],
          shapes: ['cpx41'],
          strategy: 'closest',
          hourlyBillingOnly: false,
          maxMonthlyCost: 25,
          requirement: null,
          capability: HETZNER,
        },
      }),
    );
    expect(block.headline).toBe(
      'Scaling needed — blocked by the spending ceiling',
    );
    expect(block.exits[0]).toMatchObject({
      kind: 'raise-cap',
      toEur: 31,
      label: 'Raise the spending ceiling to €31',
    });
    expect(block.exits.map((e) => e.kind)).toContain('attach');
  });

  it('says no machine is big enough, and names one that would be', () => {
    const block = alarmBlock(
      input({
        demand,
        group: {
          provider: 'hetzner',
          regions: ['fsn1'],
          shapes: ['cx22'],
          strategy: 'closest',
          hourlyBillingOnly: false,
          maxMonthlyCost: null,
          requirement: null,
          capability: HETZNER,
        },
      }),
    );
    expect(block.headline).toBe(
      'Scaling needed — no machine on the list is big enough',
    );
    expect(block.exits.find((e) => e.kind === 'add-shape')).toMatchObject({
      shape: 'cx32',
      label: 'Add cx32 to the machine list',
    });
  });

  it('names the node maximum when the fleet is at it', () => {
    const block = alarmBlock(input({ demand, ceiling: 2 }));
    expect(block.headline).toContain('at its maximum of 2 nodes');
    expect(block.exits[0]).toMatchObject({
      kind: 'raise-max-nodes',
      toNodes: 3,
    });
  });

  it('offers only attaching where Flui cannot buy', () => {
    const block = alarmBlock(
      input({
        demand,
        group: { ...input().group, capability: CONTABO, provider: 'contabo' },
      }),
    );
    expect(block.exits.map((e) => e.kind)).toEqual(['attach']);
  });
});

describe('a standing order in any region', () => {
  it('tries the cluster region first, then the others the group may buy in', () => {
    const rungs = evaluateStandingOrder(input(), 'cpx41', 'any');
    expect(rungs.map((r) => r.region)).toEqual(['fsn1', 'hel1']);
    expect(rungs.every((r) => r.outcome === 'would-buy')).toBe(true);
  });

  it('wins in the region that has it when home is sold out', () => {
    const rungs = evaluateStandingOrder(
      input({
        demand: null,
        catalogue: reading([
          {
            shape: 'cpx41',
            state: 'sold-out',
            everywhere: false,
            upIn: ['hel1'],
            downIn: ['fsn1'],
          },
        ]),
      }),
      'cpx41',
      'any',
    );
    expect(rungs.find((r) => r.outcome === 'would-buy')?.region).toBe('hel1');
    expect(rungs.find((r) => r.region === 'fsn1')?.outcome).toBe('unavailable');
  });

  it('keeps to the regions the network reaches', () => {
    const rungs = evaluateStandingOrder(
      input({ reachableRegions: ['fsn1'] }),
      'cpx41',
      'any',
    );
    expect(rungs.map((r) => r.region)).toEqual(['fsn1']);
  });

  it('says so when no region is left', () => {
    const [rung] = evaluateStandingOrder(
      input({ reachableRegions: [] }),
      'cpx41',
      'any',
    );
    expect(rung.outcome).toBe('unavailable');
    expect(rung.note).toContain('names no region');
  });

  it('leaves a named region as one rung', () => {
    expect(evaluateStandingOrder(input(), 'cx32', 'fsn1')).toHaveLength(1);
  });
});

describe('the ways out name only machines that would hold the app', () => {
  const demand = { name: 'app', cpuMillicores: 100, memoryMi: 1536 };
  const small = shape({
    shape: 'small',
    cores: 2,
    memoryMi: 2048,
    architecture: 'x86',
    prices: [{ region: 'fsn1', hourlyEur: 0.001, monthlyEur: 1 }],
  });
  const arm = shape({
    shape: 'arm16',
    cores: 4,
    memoryMi: 16384,
    architecture: 'arm',
    prices: [{ region: 'fsn1', hourlyEur: 0.002, monthlyEur: 2 }],
  });
  const big = shape({
    shape: 'big',
    cores: 4,
    memoryMi: 8192,
    architecture: 'x86',
    prices: [{ region: 'fsn1', hourlyEur: 0.01, monthlyEur: 8 }],
  });
  const onList = (shapes: string[]) =>
    input({
      demand,
      group: {
        provider: 'hetzner',
        regions: ['fsn1'],
        shapes,
        strategy: 'closest',
        hourlyBillingOnly: false,
        maxMonthlyCost: null,
        requirement: null,
        capability: HETZNER,
      },
      shapes: { shapes: [small, arm, big, CX22], read: true },
    });

  it('keeps a machine too small once the measured system share is taken', () => {
    const fixed = alarmBlock({ ...onList(['cx22']), ceiling: 5 });
    expect(fixed.exits.find((e) => e.kind === 'add-shape')?.shape).toBe(
      'small',
    );

    const measured = alarmBlock({
      ...onList(['cx22']),
      architecture: 'x86',
      reserve: { cpuMillicores: 400, memoryMi: 1100 },
    });
    expect(measured.exits.find((e) => e.kind === 'add-shape')?.shape).toBe(
      'big',
    );
  });

  it('never proposes an ARM machine to a cluster that runs on x86', () => {
    const block = alarmBlock({
      ...onList(['cx22']),
      architecture: 'x86',
      reserve: { cpuMillicores: 400, memoryMi: 1100 },
    });
    expect(block.exits.map((e) => e.shape)).not.toContain('arm16');
    expect(block.exits.map((e) => e.label).join(' ')).not.toContain('arm16');
  });

  it('refuses an ARM machine on the list by name, saying why', () => {
    const result = walkLadder({ ...onList(['arm16']), architecture: 'x86' });
    expect(result.chosen).toBeNull();
    expect(result.rungs[0]).toMatchObject({ outcome: 'refused-by-limit' });
    expect(result.rungs[0].note).toContain('ARM machine');
  });

  it('buys an ARM machine where the fleet does not say and no x86 one is on the list', () => {
    const result = walkLadder({ ...onList(['arm16']), architecture: null });
    expect(result.chosen?.shape).toBe('arm16');
  });

  it('still refuses an x86 machine to a fleet that runs on ARM', () => {
    const result = walkLadder({ ...onList(['small']), architecture: 'arm' });
    expect(result.chosen).toBeNull();
    expect(result.rungs[0].note).toContain('ARM');
  });
});

describe('a fleet never mixes architectures', () => {
  const CAX31 = shape({
    shape: 'cax31',
    cores: 8,
    memoryMi: 16384,
    architecture: 'arm',
    prices: [{ region: 'fsn1', hourlyEur: 0.001, monthlyEur: 0.5 }],
  });
  const group = (shapes: string[]) => ({
    provider: 'hetzner',
    regions: ['fsn1'],
    shapes,
    strategy: 'cheapest' as const,
    hourlyBillingOnly: false,
    maxMonthlyCost: null,
    requirement: null,
    capability: HETZNER,
  });

  it('prefers an x86 machine to a cheaper arm one where the fleet does not say', () => {
    const result = walkLadder(
      input({
        group: group(['cax31', 'cx32']),
        shapes: { shapes: [CAX31, CX32], read: true },
        architecture: null,
      }),
    );
    expect(result.chosen).toMatchObject({ shape: 'cx32' });
  });

  it('buys the arm machine for a fleet that runs on arm', () => {
    const result = walkLadder(
      input({
        group: group(['cax31', 'cx32']),
        shapes: { shapes: [CAX31, CX32], read: true },
        architecture: 'arm',
      }),
    );
    expect(result.chosen).toMatchObject({ shape: 'cax31' });
  });

  it('buys the x86 machine for a fleet that runs on x86, cheaper arm or not', () => {
    const result = walkLadder(
      input({
        group: group(['cax31', 'cx32']),
        shapes: { shapes: [CAX31, CX32], read: true },
        architecture: 'x86',
      }),
    );
    expect(result.chosen).toMatchObject({ shape: 'cx32' });
  });

  it('lists an arm machine as buyable where the fleet does not say', () => {
    const candidate = everyCandidate(
      input({
        group: group(['cax31']),
        shapes: { shapes: [CAX31], read: true },
      }),
    ).find((c) => c.shape === 'cax31');
    expect(candidate?.outcome).toBe('would-buy');
  });

  it('proposes an x86 machine to add before a cheaper arm one where the fleet does not say', () => {
    const block = alarmBlock(
      input({
        group: group(['cx22']),
        shapes: { shapes: [CX22, CX32, CAX31], read: true },
      }),
    );
    expect(block.exits.find((e) => e.kind === 'add-shape')?.shape).toBe('cx32');
  });

  it('proposes the arm machine to add to a fleet that runs on arm', () => {
    const block = alarmBlock(
      input({
        group: group(['cx22']),
        shapes: { shapes: [CX22, CX32, CAX31], read: true },
        architecture: 'arm',
      }),
    );
    expect(block.exits.find((e) => e.kind === 'add-shape')?.shape).toBe(
      'cax31',
    );
  });
});
