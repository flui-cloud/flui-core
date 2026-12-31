import { currencyOf, money } from '../../clusters/costs/provider-billing';
import {
  CatalogueReading,
  ShapeAvailability,
  upWhereAllowed,
} from '../catalogue/catalogue.core';
import {
  CandidateOutcome,
  ConsideredCandidate,
  NodeRequirement,
  PlacementStrategy,
  ANY_REGION,
} from '../scaling.core';

export const MONTH_HOURS = 730;

/**
 * What the system takes off every node before a pod can have any of it. A shape
 * that holds the request only with nothing left for the kubelet does not hold
 * it, and a purchase that leaves the pod pending is the one failure this whole
 * mechanism exists to avoid.
 */
export const NODE_RESERVE = { cpuMillicores: 200, memoryMi: 512 };

export type MachineArchitecture = 'x86' | 'arm';

export interface NodeReserve {
  cpuMillicores: number;
  memoryMi: number;
}

export interface ShapePrice {
  region: string;
  hourlyEur: number | null;
  monthlyEur: number | null;
}

/** A shape as the provider's own catalogue describes it. */
/** Where the provider itself says a shape can be had right now. */
export interface ShapeUpIn {
  region: string;
  up: boolean;
}

export interface ShapeFact {
  shape: string;
  cores: number;
  memoryMi: number;
  deprecated: boolean;
  supportsHourlyBilling: boolean;
  /** Absent where the provider does not say; never guessed from the name. */
  architecture?: MachineArchitecture | null;
  prices: ShapePrice[];
  /**
   * The provider's own availability, per region.
   *
   * Null where the provider does not publish it — which is not the same as
   * publishing that nothing is available, and must not be read as a refusal.
   */
  availability: ShapeUpIn[] | null;
}

export interface ShapeFactsReading {
  shapes: ShapeFact[];
  /** False when nobody could read the provider's sizes, which is not an empty catalogue. */
  read: boolean;
  /** How long ago the provider was asked; absent on a reading that was not held. */
  ageSeconds?: number;
}

export interface PendingDemand {
  name: string;
  cpuMillicores: number;
  memoryMi: number;
}

export interface FleetFacts {
  nodes: number;
  /** The shape of each node, where the fleet knows it. */
  shapes: string[];
  /** The region of each node, where the fleet knows it. */
  regions: string[];
  /** What the priced nodes already commit to. A floor, not the whole bill. */
  committedMonthlyEur: number;
  unpricedNodes: number;
}

/** A node row, reduced to what a fleet reading takes from it. */
export interface PricedNodeRow {
  serverType?: string | null;
  region?: string | null;
  hourlyPriceEur?: number | null;
}

/**
 * What a shape costs in a month, the way the provider bills it: its published
 * monthly price, which is also the cap on an hourly bill. Hourly × 730 only
 * where the provider publishes no monthly figure — it runs 15–17% above the
 * list price on Hetzner, and a ceiling checked against it trips early.
 */
export function listMonthlyOf(
  shapes: ShapeFactsReading | null | undefined,
  shape: string | null | undefined,
  region: string | null | undefined,
  hourlyEur: number | null,
): number | null {
  const fact = shape
    ? shapes?.shapes.find((entry) => entry.shape === shape)
    : undefined;
  const price =
    fact?.prices.find((entry) => entry.region === region) ??
    (region ? undefined : fact?.prices[0]);
  if (price?.monthlyEur !== null && price?.monthlyEur !== undefined) {
    return price.monthlyEur;
  }
  const hourly = hourlyEur ?? price?.hourlyEur ?? null;
  return hourly === null ? null : hourly * MONTH_HOURS;
}

/**
 * The fleet as the node rows describe it, falling back to the cluster's own
 * count where the table holds no row: installations older than the writing of
 * those rows have machines running that nothing ever recorded, and a fleet of
 * zero would be the one reading that is certainly wrong.
 *
 * A node with no price contributes nothing rather than zero, and is counted, so
 * the total is a floor whenever `unpricedNodes` is not 0.
 */
export function fleetOf(
  rows: PricedNodeRow[],
  fallback: { nodes: number; shape: string | null },
  shapes?: ShapeFactsReading | null,
): FleetFacts {
  if (!rows.length) {
    return {
      nodes: fallback.nodes,
      shapes: fallback.shape
        ? Array.from({ length: fallback.nodes }, () => fallback.shape as string)
        : [],
      regions: [],
      committedMonthlyEur: 0,
      unpricedNodes: fallback.nodes,
    };
  }

  const priced = rows.filter(
    (row): row is PricedNodeRow & { hourlyPriceEur: number } =>
      typeof row.hourlyPriceEur === 'number',
  );
  return {
    nodes: rows.length,
    shapes: rows
      .map((row) => row.serverType)
      .filter((shape): shape is string => Boolean(shape)),
    regions: rows
      .map((row) => row.region)
      .filter((region): region is string => Boolean(region)),
    committedMonthlyEur: priced.reduce(
      (total, row) =>
        total +
        (listMonthlyOf(
          shapes,
          row.serverType,
          row.region,
          row.hourlyPriceEur,
        ) ?? row.hourlyPriceEur * MONTH_HOURS),
      0,
    ),
    unpricedNodes: rows.length - priced.length,
  };
}

export interface LadderCapability {
  canProvision: boolean;
  hasCatalogue: boolean;
  billing: 'hourly' | 'monthly' | 'none';
}

export interface LadderGroup {
  provider: string;
  regions: string[];
  shapes: string[];
  strategy: PlacementStrategy;
  hourlyBillingOnly: boolean;
  maxMonthlyCost: number | null;
  requirement: NodeRequirement | null;
  capability: LadderCapability;
}

export interface LadderInput {
  group: LadderGroup;
  clusterRegion: string;
  /**
   * Where a node could actually join this cluster from, or null where
   * geography fences nothing.
   *
   * Fences the catalogue as well as the group's own list: a group that names no
   * region means "anywhere on offer", and anywhere on offer includes regions
   * this cluster's private network has never been able to reach.
   */
  reachableRegions: string[] | null;
  /** `max` for urgency and `desired` for opportunity: how far this force may go. */
  ceiling: number;
  fleet: FleetFacts;
  demand: PendingDemand | null;
  shapes: ShapeFactsReading;
  catalogue: CatalogueReading;
  /**
   * What a new node gives the system before an app can have any of it, as
   * measured on the nodes already running. Absent: `NODE_RESERVE`.
   */
  reserve?: NodeReserve;
  /** What every node of the fleet runs on. Null or absent: unknown or mixed. */
  architecture?: MachineArchitecture | null;
  /**
   * Where the fleet does not say what it runs on, the architecture tried
   * first; set by the ladder itself, never by a caller.
   */
  triedFirst?: MachineArchitecture;
}

export interface LadderRung {
  step: number;
  describes: string;
  shape: string | null;
  region: string | null;
  hourlyEur: number | null;
  outcome: CandidateOutcome;
  note?: string;
}

export interface LadderResult {
  rungs: LadderRung[];
  /** The rung that would win, and null whenever the answer is an alarm. */
  chosen: LadderRung | null;
  /** The sentence addressed to a person, on an alarm. */
  asks: string | null;
}

interface Candidate {
  shape: string;
  region: string;
  fact: ShapeFact | null;
  hourlyEur: number | null;
  monthlyEur: number | null;
  outcome: CandidateOutcome;
  note?: string;
  preference: number;
  regionRank: number;
}

interface LadderStep {
  describes: string;
  preferredOnly: boolean;
  homeOnly: boolean;
  /** Every region the group may buy in at once, the cluster's own included. */
  everywhere?: boolean;
}

const STEPS: LadderStep[] = [
  {
    describes: 'The first machine on the list, in the cluster’s own region',
    preferredOnly: true,
    homeOnly: true,
  },
  {
    describes:
      'The first machine on the list, in any region this group may add nodes in',
    preferredOnly: true,
    homeOnly: false,
  },
  {
    describes:
      'Any machine on the list that is big enough, in the cluster’s own region',
    preferredOnly: false,
    homeOnly: true,
  },
  {
    describes:
      'Any machine on the list that is big enough, in any region this group may add nodes in',
    preferredOnly: false,
    homeOnly: false,
  },
];

/** `spread` has no home to try first: the region with the fewest nodes is where it looks. */
const SPREAD_STEPS: LadderStep[] = [
  {
    describes:
      'The first machine on the list, in the region this group may add nodes in that holds the fewest nodes',
    preferredOnly: true,
    homeOnly: false,
    everywhere: true,
  },
  {
    describes:
      'Any machine on the list that is big enough, in the region this group may add nodes in that holds the fewest nodes',
    preferredOnly: false,
    homeOnly: false,
    everywhere: true,
  },
];

/**
 * The reasons a rung can lose, ordered by how near the rung came to buying.
 *
 * A shape that fits and is to be had and is refused by a setting is one
 * checkbox away from a purchase; a shape that cannot hold the request was never
 * a candidate. The rung reports the nearest miss, because that is the one a
 * person can act on.
 */
const REFUSED_BY_LIMIT: CandidateOutcome = 'refused-by-limit';

const NEARNESS: CandidateOutcome[] = [
  REFUSED_BY_LIMIT,
  'over-budget',
  'unavailable',
  'does-not-fit',
];

/**
 * The urgency ladder: five rungs, walked in order, stopping at the first that
 * would work.
 *
 * Nothing here waits and nothing here spends. Every rung that loses says why it
 * lost, which is the substance of the answer — an autoscaler is only ever asked
 * why it did *not* scale.
 */
export function walkLadder(input: LadderInput): LadderResult {
  if (input.architecture) return walkRungs(input);
  const x86 = walkRungs({ ...input, triedFirst: 'x86' });
  return namesAMachine(x86) ? x86 : walkRungs(input);
}

function namesAMachine(result: LadderResult): boolean {
  return (
    result.chosen !== null ||
    result.rungs.some((rung) => rung.outcome === 'alert' && rung.shape)
  );
}

function walkRungs(input: LadderInput): LadderResult {
  const rungs: LadderRung[] = [];
  const preferred = preferredShape(input);

  // The four steps differ by which shape and which region they will accept.
  // With no shape to name anywhere they cannot differ at all, and walking them
  // prints the same non-answer four times — which reads as four things tried.
  const nothingToName =
    !preferred &&
    input.group.shapes.length === 0 &&
    input.shapes.shapes.length === 0;
  const ladder = input.group.strategy === 'spread' ? SPREAD_STEPS : STEPS;
  const steps = nothingToName ? ladder.slice(0, 1) : ladder;

  for (const [index, step] of steps.entries()) {
    const rung = walkStep(input, index + 1, step, preferred);
    rungs.push(rung);
    if (rung.outcome === 'would-buy') {
      // Where nothing can be provisioned the winning rung is still not a
      // purchase: it is the machine an alarm asks a person to attach.
      if (!input.group.capability.canProvision) {
        const alerted = asAlert(rung, input);
        rungs[rungs.length - 1] = alerted;
        return { rungs, chosen: null, asks: alerted.note ?? null };
      }
      return { rungs, chosen: rung, asks: null };
    }
  }

  const asks = alarmAsk(input, rungs);
  rungs.push({
    step: ladder.length + 1,
    describes: 'Nothing left to try',
    shape: null,
    region: null,
    hourlyEur: null,
    outcome: 'alert',
    note: asks,
  });
  return { rungs, chosen: null, asks };
}

/**
 * The shape the group would rather have. Its own order of preference, except
 * under `uniform`, where the preference is whatever the fleet already is —
 * which is what happens today without anybody choosing it.
 */
export function preferredShape(input: LadderInput): string | null {
  const declared = input.group.shapes;
  if (!declared.length) return null;
  if (input.group.strategy !== 'uniform') return declared[0];
  const dominant = dominantShape(input.fleet.shapes);
  return dominant && declared.includes(dominant) ? dominant : declared[0];
}

function dominantShape(shapes: string[]): string | null {
  const counts = new Map<string, number>();
  for (const shape of shapes) {
    counts.set(shape, (counts.get(shape) ?? 0) + 1);
  }
  let best: string | null = null;
  let bestCount = 0;
  for (const [shape, count] of counts) {
    if (count > bestCount) {
      best = shape;
      bestCount = count;
    }
  }
  return best;
}

function shapesFor(
  input: LadderInput,
  preferredOnly: boolean,
  preferred: string | null,
): string[] {
  if (!preferredOnly) return input.group.shapes;
  return preferred ? [preferred] : [];
}

function walkStep(
  input: LadderInput,
  step: number,
  shape: LadderStep,
  preferred: string | null,
): LadderRung {
  const shapes = shapesFor(input, shape.preferredOnly, preferred);
  const regions = regionsFor(input, shape.homeOnly, shape.everywhere);

  if (!shapes.length) {
    return {
      step,
      describes: shape.describes,
      shape: null,
      region: null,
      hourlyEur: null,
      outcome: 'unavailable',
      note: noShapeNote(input),
    };
  }
  if (!regions.length) {
    return {
      step,
      describes: shape.describes,
      shape: shapes[0],
      region: null,
      hourlyEur: null,
      // Only the home rung is a refusal: there the group excludes the region
      // its own cluster sits in, which is a rule somebody wrote. A fallback
      // rung with nowhere left to look is not refusing anything.
      outcome: shape.homeOnly ? REFUSED_BY_LIMIT : 'unavailable',
      note: noRegionNote(input, shape.homeOnly),
    };
  }

  const candidates = rank(
    shapes.flatMap((name) =>
      regions.map((region) => judge(input, name, region)),
    ),
    input,
  );

  const winner = candidates.find((c) => c.outcome === 'would-buy');
  if (winner) return toRung(step, shape.describes, winner);

  const nearest =
    NEARNESS.map((outcome) =>
      candidates.find((c) => c.outcome === outcome),
    ).find((c): c is Candidate => c !== undefined) ?? candidates[0];
  return toRung(step, shape.describes, nearest);
}

function toRung(
  step: number,
  describes: string,
  candidate: Candidate,
): LadderRung {
  return {
    step,
    describes,
    shape: candidate.shape,
    region: candidate.region,
    hourlyEur: candidate.hourlyEur,
    outcome: candidate.outcome,
    note: candidate.note,
  };
}

function asAlert(rung: LadderRung, input: LadderInput): LadderRung {
  return {
    ...rung,
    outcome: 'alert',
    note: manualPurchaseAsk(rung, input),
  };
}

/**
 * Where the group named no region, the regions the provider offers the shape in
 * are the ones it may buy in: an empty allow-list is "anywhere", never
 * "nowhere".
 */
function regionsFor(
  input: LadderInput,
  homeOnly: boolean,
  everywhere = false,
): string[] {
  const declared = input.group.regions.length
    ? input.group.regions
    : offeredRegions(input);
  const reachable = input.reachableRegions;
  const allowed = reachable
    ? declared.filter((region) => reachable.includes(region))
    : declared;
  if (everywhere) return allowed;
  if (homeOnly) {
    return allowed.includes(input.clusterRegion) ? [input.clusterRegion] : [];
  }
  return allowed.filter((region) => region !== input.clusterRegion);
}

function offeredRegions(input: LadderInput): string[] {
  const regions = new Set<string>();
  for (const shape of input.shapes.shapes) {
    if (!input.group.shapes.includes(shape.shape)) continue;
    for (const region of offeredIn(shape)) regions.add(region);
  }
  return [...regions];
}

/** A provider may name where a machine is sold without telling its price. */
function offeredIn(shape: ShapeFact): string[] {
  return [
    ...shape.prices.map((entry) => entry.region),
    ...(shape.availability ?? []).map((entry) => entry.region),
  ];
}

function judge(input: LadderInput, shape: string, region: string): Candidate {
  const fact =
    input.shapes.shapes.find((entry) => entry.shape === shape) ?? null;
  const price = fact?.prices.find((entry) => entry.region === region) ?? null;
  const base: Candidate = {
    shape,
    region,
    fact,
    hourlyEur: price?.hourlyEur ?? null,
    monthlyEur: price?.monthlyEur ?? null,
    outcome: 'would-buy',
    preference: Math.max(0, input.group.shapes.indexOf(shape)),
    regionRank: regionRank(input, region),
  };

  const refused = refusedBy(input, base);
  if (refused) return { ...base, ...refused };

  const floor = budgetFloorNote(input);
  return floor ? { ...base, note: floor } : base;
}

/**
 * What the budget check could not prove.
 *
 * `over-budget` fires only on certainty, since an unpriced node adds nothing to
 * the committed figure — so clearing the ceiling is never proof of being under
 * it. Where the fleet is only partly priced the figure the ceiling was checked
 * against is a floor, and it is said out loud rather than left to be inferred
 * from a number that looks exact.
 */
export function budgetFloorNote(input: LadderInput): string | null {
  const cap = input.group.maxMonthlyCost;
  if (cap === null || input.fleet.unpricedNodes === 0) return null;
  const currency = currencyOf(input.group.provider);
  return `${money(round(input.fleet.committedMonthlyEur), currency)} a month is committed over the priced nodes alone: ${input.fleet.unpricedNodes} node(s) carry no price, so the figure weighed against the ${money(cap, currency)} spending ceiling is a floor and not the bill.`;
}

interface Verdict {
  outcome: CandidateOutcome;
  note: string;
}

function refusedBy(input: LadderInput, candidate: Candidate): Verdict | null {
  const { group, fleet } = input;

  if (fleet.nodes >= input.ceiling) {
    return {
      outcome: REFUSED_BY_LIMIT,
      note: `The fleet is at ${fleet.nodes} nodes and this force may not go past ${input.ceiling}.`,
    };
  }

  // Only where Flui can actually buy. On a provider with no create API the
  // missing API is the reason every rung fails, and saying "refused by a limit"
  // there would hide it behind a setting nobody chose.
  if (
    group.capability.canProvision &&
    group.hourlyBillingOnly &&
    group.capability.billing === 'monthly'
  ) {
    return {
      outcome: REFUSED_BY_LIMIT,
      note: `${group.provider} bills monthly and this group takes hourly billing only, so every shape it publishes is refused.`,
    };
  }

  if (!candidate.fact) {
    return {
      outcome: 'unavailable',
      note: input.shapes.read
        ? `${group.provider} publishes no shape called ${candidate.shape}.`
        : `The sizes of ${group.provider} could not be read, so nothing here can say what ${candidate.shape} holds or costs.`,
    };
  }

  if (candidate.fact.deprecated) {
    return {
      outcome: REFUSED_BY_LIMIT,
      note: `${candidate.shape} is deprecated: adding one now adds a machine on its way out.`,
    };
  }
  if (
    group.capability.canProvision &&
    group.hourlyBillingOnly &&
    !candidate.fact.supportsHourlyBilling
  ) {
    return {
      outcome: REFUSED_BY_LIMIT,
      note: `${candidate.shape} is a monthly commitment and this group takes hourly billing only.`,
    };
  }

  const arch = input.architecture;
  if (
    arch &&
    candidate.fact.architecture &&
    candidate.fact.architecture !== arch
  ) {
    return {
      outcome: REFUSED_BY_LIMIT,
      note: `${candidate.shape} is an ${archWord(candidate.fact.architecture)} machine and this cluster runs on ${archWord(arch)}: what runs here would not start on it.`,
    };
  }
  const first = input.triedFirst;
  if (
    !arch &&
    first &&
    candidate.fact.architecture &&
    candidate.fact.architecture !== first
  ) {
    return {
      outcome: REFUSED_BY_LIMIT,
      note: `${candidate.shape} is an ${archWord(candidate.fact.architecture)} machine: the fleet does not say what it runs on, so an ${archWord(first)} one is tried first, and an ${archWord(candidate.fact.architecture)} one only where none would do.`,
    };
  }

  const fit = doesNotFit(
    candidate.fact,
    input.demand,
    input.reserve ?? NODE_RESERVE,
  );
  if (fit) return fit;

  if (!offeredIn(candidate.fact).includes(candidate.region)) {
    return {
      outcome: 'unavailable',
      note: `${candidate.shape} is not offered in ${candidate.region}.`,
    };
  }

  const down = reportedDown(input, candidate);
  if (down) return down;

  return overBudget(input, candidate);
}

function archWord(arch: MachineArchitecture): string {
  return arch === 'arm' ? 'ARM' : 'x86';
}

function doesNotFit(
  fact: ShapeFact,
  demand: PendingDemand | null,
  reserve: NodeReserve,
): Verdict | null {
  if (!demand) return null;
  const cpu = fact.cores * 1000 - reserve.cpuMillicores;
  const memory = fact.memoryMi - reserve.memoryMi;
  if (cpu >= demand.cpuMillicores && memory >= demand.memoryMi) return null;
  return {
    outcome: 'does-not-fit',
    note: `${fact.shape} leaves ${Math.max(0, Math.round(cpu))}m and ${Math.max(0, Math.round(memory))}Mi free once the system takes its share, and the app waiting needs ${demand.cpuMillicores}m and ${demand.memoryMi}Mi.`,
  };
}

/**
 * A shape the catalogue does not name is not ruled out: not knowing narrows
 * nothing, and walking past a rung on the strength of silence would be the
 * catalogue deciding rather than informing.
 */
function reportedDown(
  input: LadderInput,
  candidate: Candidate,
): Verdict | null {
  // The provider's own word comes first, and settles it either way. It is
  // authenticated, live, and already in the response this pass fetched for
  // shapes and prices — nothing is saved by preferring a third party's cache.
  const own = candidate.fact.availability?.find(
    (entry) => entry.region === candidate.region,
  );
  if (own) {
    return own.up
      ? null
      : {
          outcome: 'unavailable',
          note: `${input.group.provider} reports ${candidate.shape} unavailable in ${candidate.region} right now.`,
        };
  }

  const availability: ShapeAvailability | undefined =
    input.catalogue.shapes.find((entry) => entry.shape === candidate.shape);
  if (!availability) return null;
  if (upWhereAllowed(availability, [candidate.region]).length) return null;

  // The provider did not say, and only the outside catalogue did. On the
  // patient side waiting is the mechanism, so its word is enough to hold off.
  // With a pod already stuck it is not: a cached reading from a service this
  // installation may not even reach must not walk urgency past a rung it could
  // have taken. It informs the ordering; it does not decide.
  if (input.demand) return null;

  return {
    outcome: 'unavailable',
    note: `The availability catalogue reports ${candidate.shape} down in ${candidate.region}${agedBy(input.catalogue)}.`,
  };
}

function agedBy(reading: CatalogueReading): string {
  return reading.ageSeconds === null
    ? ' (age of that reading unknown)'
    : ` (read ${reading.ageSeconds}s ago)`;
}

function overBudget(input: LadderInput, candidate: Candidate): Verdict | null {
  const cap = input.group.maxMonthlyCost;
  if (cap === null) return null;
  const monthly = monthlyOf(candidate);
  const currency = currencyOf(input.group.provider);
  if (monthly === null) {
    return {
      outcome: 'over-budget',
      note: `The price of ${candidate.shape} in ${candidate.region} cannot be read, so Flui cannot keep it under the spending ceiling of ${money(cap, currency)}.`,
    };
  }
  const committed = input.fleet.committedMonthlyEur;
  if (committed + monthly <= cap) return null;
  const unpriced = input.fleet.unpricedNodes
    ? ` — and ${input.fleet.unpricedNodes} node(s) carry no price, so the real bill is higher still`
    : '';
  return {
    outcome: 'over-budget',
    note: `${money(round(committed), currency)} a month is already committed and ${candidate.shape} in ${candidate.region} adds ${money(round(monthly), currency)}, against a spending ceiling of ${money(cap, currency)}${unpriced}.`,
  };
}

function monthlyOf(candidate: Candidate): number | null {
  if (candidate.monthlyEur !== null) return candidate.monthlyEur;
  return candidate.hourlyEur === null
    ? null
    : candidate.hourlyEur * MONTH_HOURS;
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

function regionRank(input: LadderInput, region: string): number {
  if (region === input.clusterRegion) return -1;
  const declared = input.group.regions.indexOf(region);
  return declared === -1 ? Number.MAX_SAFE_INTEGER : declared;
}

/**
 * The strategies choose among the shapes that already survived the filter.
 * None of them can promote a shape that does not hold the request, because such
 * a shape never reaches here.
 */
function rank(candidates: Candidate[], input: LadderInput): Candidate[] {
  const preferred = preferredShape(input);
  const crowd = nodesByRegion(input.fleet.regions);
  const compare = comparator(
    input.group.strategy,
    preferred,
    (region) => crowd.get(region) ?? 0,
  );
  return [...candidates].sort(compare);
}

export function nodesByRegion(regions: string[]): Map<string, number> {
  const count = new Map<string, number>();
  for (const region of regions) count.set(region, (count.get(region) ?? 0) + 1);
  return count;
}

function comparator(
  strategy: PlacementStrategy,
  preferred: string | null,
  nodesIn: (region: string) => number,
): (a: Candidate, b: Candidate) => number {
  switch (strategy) {
    case 'cheapest':
      return (a, b) =>
        byPrice(a, b) ||
        a.preference - b.preference ||
        a.regionRank - b.regionRank;
    case 'closest':
      return (a, b) =>
        a.regionRank - b.regionRank ||
        a.preference - b.preference ||
        byPrice(a, b);
    case 'roomiest':
      return (a, b) =>
        byRoom(a, b) || byPrice(a, b) || a.regionRank - b.regionRank;
    case 'uniform':
      return (a, b) =>
        Number(a.shape !== preferred) - Number(b.shape !== preferred) ||
        a.preference - b.preference ||
        a.regionRank - b.regionRank ||
        byPrice(a, b);
    case 'spread':
      return (a, b) =>
        nodesIn(a.region) - nodesIn(b.region) ||
        a.preference - b.preference ||
        byPrice(a, b) ||
        a.regionRank - b.regionRank;
  }
}

/** A price nobody knows sorts last rather than as free. */
function byPrice(a: Candidate, b: Candidate): number {
  if (a.hourlyEur === b.hourlyEur) return 0;
  if (a.hourlyEur === null) return 1;
  if (b.hourlyEur === null) return -1;
  return a.hourlyEur - b.hourlyEur;
}

function byRoom(a: Candidate, b: Candidate): number {
  const memory = (b.fact?.memoryMi ?? 0) - (a.fact?.memoryMi ?? 0);
  return memory || (b.fact?.cores ?? 0) - (a.fact?.cores ?? 0);
}

function noShapeNote(input: LadderInput): string {
  return input.group.capability.hasCatalogue
    ? `No machines are chosen, so there is nothing this group may add on ${input.group.provider}.`
    : `${input.group.provider} publishes no catalogue, so no rung can name a shape here.`;
}

function noRegionNote(input: LadderInput, homeOnly: boolean): string {
  if (homeOnly) {
    return `The cluster sits in ${input.clusterRegion}, which is not among the regions this group may add nodes in.`;
  }
  return input.group.regions.length
    ? `There is no second region to try: this group may only add nodes in ${input.group.regions.join(', ')}.`
    : 'No other region is known to offer these shapes.';
}

/** What a machine has to hold, said the way a person would go and buy one. */
export function requirementLine(input: LadderInput): string {
  if (input.demand) {
    return `${input.demand.cpuMillicores}m of CPU and ${input.demand.memoryMi}Mi of memory (plus room for the system)`;
  }
  if (input.group.requirement) {
    // "500m of CPU" reads correctly and "4 of CPU" does not. A requirement is
    // written by a person and may carry a unit or not; the sentence has to work
    // either way, because it is the whole of what an alarm can say here.
    const cpu = /^\d+(\.\d+)?$/.test(input.group.requirement.cpu.trim())
      ? `${input.group.requirement.cpu} CPU`
      : `${input.group.requirement.cpu} of CPU`;
    return `${cpu} and ${input.group.requirement.memory} of memory`;
  }
  return 'the capacity this cluster is short of';
}

function manualPurchaseAsk(rung: LadderRung, input: LadderInput): string {
  const price =
    pricePhrase(rung, input.shapes, currencyOf(input.group.provider)) ??
    ', price unknown';
  return `Create a ${rung.shape} in ${rung.region}${price} and join it with \`flui node connect\`. Flui cannot create a server on ${input.group.provider}.`;
}

/**
 * The last rung, and on two of the three capability cases it is the whole
 * product rather than a step toward one.
 */
export function alarmAsk(input: LadderInput, rungs: LadderRung[]): string {
  const need = requirementLine(input);

  if (!input.group.capability.hasCatalogue) {
    return `Attach a machine holding ${need} and join it with \`flui node connect\`. ${input.group.provider} publishes no catalogue, so no shape and no price can be named here.`;
  }

  const named = rungs.find((rung) => rung.shape !== null);
  const because = rungs
    .filter((rung) => rung.note)
    .map((rung) => rung.note as string)
    .filter((note, index, all) => all.indexOf(note) === index)
    .join(' ');

  if (!input.group.capability.canProvision) {
    const shape = named?.shape
      ? `The nearest shape this group names is ${named.shape}. `
      : '';
    return `Attach a machine holding ${need} and join it with \`flui node connect\`: Flui cannot create a server on ${input.group.provider}. ${shape}${because}`;
  }

  const perMachine = whyEachMachine(input);
  return `Nothing this group may add can be had for ${need}. ${perMachine || because} Widen its shapes or regions, raise its spending ceiling, or attach a machine yourself.`;
}

/**
 * Why each machine on the list was passed over, one sentence each.
 *
 * The ladder keeps one reason per step, which is the first choice's: with the
 * first choice sold out and the second too small, the alarm named only the
 * first and left a person wondering about the second. Fitting does not depend
 * on the region, so a machine too small is said once; one sold out is said
 * with every region it is sold out in.
 */
export function whyEachMachine(input: LadderInput): string {
  const regions = [...regionsFor(input, true), ...regionsFor(input, false)];
  if (!regions.length) return '';

  return input.group.shapes
    .map((shape) => {
      const judged = regions.map((region) => judge(input, shape, region));
      if (judged.some((c) => c.outcome === 'would-buy')) return '';
      const small = judged.find((c) => c.outcome === 'does-not-fit');
      if (small) {
        const why = (small.note ?? '').replace(`${shape} leaves`, 'it leaves');
        return `${shape} is too small: ${why || 'it would not hold what is waiting.'}`;
      }
      const missing = judged.filter((c) => c.outcome === 'unavailable');
      const out = missing
        .filter((c) => reportedDown(input, c))
        .map((c) => c.region);
      const absent = missing
        .filter((c) => !reportedDown(input, c))
        .map((c) => c.region);
      const pricey = judged.some((c) => c.outcome === 'over-budget');
      const parts: string[] = [];
      if (out.length) parts.push(`sold out in ${listed(out)}`);
      if (absent.length) parts.push(`not offered in ${listed(absent)}`);
      if (pricey) parts.push('over the spending ceiling where it is on offer');
      const refused = judged.find((c) => c.outcome === 'refused-by-limit');
      if (!parts.length && refused?.note) return `${shape}: ${refused.note}`;
      return parts.length ? `${shape} is ${parts.join(', and ')}.` : '';
    })
    .filter(Boolean)
    .join(' ');
}

/**
 * Every machine the group names, in every region it may buy in, each judged the
 * way the alarm sentence judges it. The ladder keeps one rung per step; an alarm
 * that shows only those makes a table shorter than the sentence beside it.
 */
export function everyCandidate(input: LadderInput): ConsideredCandidate[] {
  const regions = [
    ...regionsFor(input, true),
    ...regionsFor(input, false),
  ].filter((region, index, all) => all.indexOf(region) === index);
  return input.group.shapes.flatMap((shape) =>
    regions.map((region) => {
      const judged = judge(input, shape, region);
      return {
        shape,
        region,
        hourlyEur: judged.hourlyEur,
        outcome: judged.outcome,
        ...(judged.note ? { note: judged.note } : {}),
      };
    }),
  );
}

function listed(items: string[]): string {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

/**
 * One shape in one region, for a standing order that has already named both.
 *
 * The patient side does not walk a ladder: it is waiting for a particular
 * machine in a particular place, and every reason a rung can lose applies to it
 * unchanged.
 */
/**
 * A standing order that names no region waits for the first region of the
 * group that sells the machine: one rung per region it may buy in, the
 * cluster's own first, so the fleet stays close when it can.
 */
export function evaluateStandingOrder(
  input: LadderInput,
  shape: string,
  region: string,
): LadderRung[] {
  if (region !== ANY_REGION) return [evaluateShape(input, shape, region)];
  const regions = [...regionsFor(input, true), ...regionsFor(input, false)];
  if (!regions.length) {
    return [
      {
        step: 1,
        describes: `${shape} in any region`,
        shape,
        region: ANY_REGION,
        hourlyEur: null,
        outcome: 'unavailable',
        note: `This group names no region its network reaches where ${shape} is sold.`,
      },
    ];
  }
  return regions.map((r) => evaluateShape(input, shape, r));
}

export function evaluateShape(
  input: LadderInput,
  shape: string,
  region: string,
): LadderRung {
  const candidate = judge(input, shape, region);
  return {
    step: 1,
    describes: `${shape} in ${region}`,
    shape,
    region,
    hourlyEur: candidate.hourlyEur,
    outcome: candidate.outcome,
    note: candidate.note,
  };
}

/** What the rungs amount to, without repeating a reason two of them share. */
/**
 * Why the rungs lost — and never the alarm's own sentence.
 *
 * The last rung of a ladder that found nothing carries the ask, which is
 * printed on its own line beside this one. Folding it in here made `why` end
 * with the whole of `asks` repeated word for word, on the command people run
 * precisely when they want the short version.
 */
export function reasonsOf(rungs: LadderRung[]): string {
  const notes = rungs
    .filter((rung) => rung.outcome !== 'alert')
    .map((rung) => rung.note)
    .filter((note): note is string => Boolean(note));
  return [...new Set(notes)].join(' ');
}

/** ` at €0.0136/h, €8.49 a month`, with the month the provider bills. */
export function pricePhrase(
  rung: Pick<LadderRung, 'shape' | 'region' | 'hourlyEur'>,
  shapes: ShapeFactsReading | null | undefined,
  currency: string,
): string | null {
  const monthly = listMonthlyOf(
    shapes,
    rung.shape,
    rung.region,
    rung.hourlyEur,
  );
  if (monthly === null) return null;
  const hourly =
    rung.hourlyEur === null ? '' : ` at ${money(rung.hourlyEur, currency)}/h,`;
  return `${hourly} ${money(round(monthly), currency)} a month`;
}

export function monthlyFrom(hourlyEur: number | null): number | null {
  return hourlyEur === null ? null : round(hourlyEur * MONTH_HOURS);
}

export function roundEur(value: number): number {
  return round(value);
}

export const ALARM_EXIT_KINDS = [
  'raise-cap',
  'raise-max-nodes',
  'add-shape',
  'attach',
] as const;
export type AlarmExitKind = (typeof ALARM_EXIT_KINDS)[number];

export interface AlarmExit {
  kind: AlarmExitKind;
  label: string;
  /** For `raise-cap`: the smallest spending ceiling that lets the nearest machine through. */
  toEur: number | null;
  /** For `raise-max-nodes`. */
  toNodes: number | null;
  /** For `add-shape`: a machine the group does not name that would work now. */
  shape: string | null;
}

export interface AlarmBlock {
  /** "Scaling needed — blocked by the spending ceiling" */
  headline: string;
  exits: AlarmExit[];
}

const exit = (
  kind: AlarmExitKind,
  label: string,
  extra: Partial<AlarmExit> = {},
): AlarmExit => ({
  kind,
  label,
  toEur: null,
  toNodes: null,
  shape: null,
  ...extra,
});

/**
 * What stands in the way of a purchase, as one headline and the ways out a
 * person can take, each computed rather than suggested: the ceiling that would
 * be enough, the machine that would work.
 */
export function alarmBlock(input: LadderInput): AlarmBlock {
  const attach = exit('attach', 'Attach a machine yourself');
  if (!input.group.capability.canProvision) {
    return {
      headline: `Scaling needed — Flui cannot add a node on ${input.group.provider}`,
      exits: [attach],
    };
  }

  const regions = [...regionsFor(input, true), ...regionsFor(input, false)];
  const judged = input.group.shapes.flatMap((shape) =>
    regions.map((region) => judge(input, shape, region)),
  );
  const exits: AlarmExit[] = [];
  let headline = 'Scaling needed — nothing this group may add can be had';

  const atCeiling = input.fleet.nodes >= input.ceiling;
  const overBudget = judged.filter((c) => c.outcome === 'over-budget');
  const soldOut = judged.filter((c) => c.outcome === 'unavailable');
  const fits = judged.some((c) => c.outcome !== 'does-not-fit');

  if (atCeiling) {
    headline = `Scaling needed — the group is at its maximum of ${input.ceiling} nodes`;
    exits.push(
      exit('raise-max-nodes', `Raise max nodes to ${input.fleet.nodes + 1}`, {
        toNodes: input.fleet.nodes + 1,
      }),
    );
  } else if (overBudget.length) {
    headline = 'Scaling needed — blocked by the spending ceiling';
  } else if (!judged.length) {
    headline = 'Scaling needed — the group names no machine it may add';
  } else if (!fits) {
    headline = 'Scaling needed — no machine on the list is big enough';
  } else if (soldOut.some((c) => reportedDown(input, c))) {
    headline = 'Scaling needed — every machine on the list is sold out';
  } else if (soldOut.length) {
    headline = 'Scaling needed — no machine on the list is offered here';
  }

  const cheapestOver = overBudget
    .map((c) => monthlyOf(c))
    .filter((m): m is number => m !== null)
    .sort((a, b) => a - b)[0];
  if (cheapestOver !== undefined) {
    const to = Math.ceil(input.fleet.committedMonthlyEur + cheapestOver);
    exits.push(
      exit(
        'raise-cap',
        `Raise the spending ceiling to ${money(to, currencyOf(input.group.provider))}`,
        { toEur: to },
      ),
    );
  }

  const suggestion = shapeToAdd(input, regions);
  exits.push(
    exit(
      'add-shape',
      suggestion
        ? `Add ${suggestion.shape} to the machine list`
        : 'Add a machine type',
      { shape: suggestion?.shape ?? null },
    ),
  );
  if (suggestion?.overBudgetTo && cheapestOver === undefined) {
    exits.push(
      exit(
        'raise-cap',
        `Raise the spending ceiling to ${money(suggestion.overBudgetTo, currencyOf(input.group.provider))} (${suggestion.shape} needs it)`,
        { toEur: suggestion.overBudgetTo },
      ),
    );
  }
  exits.push(attach);
  return { headline, exits };
}

/**
 * The cheapest machine the group does not name that would be bought right now;
 * failing that, the cheapest one only the money ceiling keeps out, with the
 * ceiling that would let it in.
 */
function shapeToAdd(
  input: LadderInput,
  regions: string[],
): { shape: string; overBudgetTo: number | null } | null {
  const judged = input.shapes.shapes
    .filter(
      (fact) => !input.group.shapes.includes(fact.shape) && !fact.deprecated,
    )
    .flatMap((fact) =>
      regions.map((region) => judge(input, fact.shape, region)),
    );
  const cheapest = (outcome: CandidateOutcome) =>
    x86FirstWhereUnknown(
      input,
      judged.filter((c) => c.outcome === outcome),
    ).sort(
      (a, b) => (monthlyOf(a) ?? Infinity) - (monthlyOf(b) ?? Infinity),
    )[0];
  const now = cheapest('would-buy');
  if (now) return { shape: now.shape, overBudgetTo: null };
  const pricey = cheapest('over-budget');
  const monthly = pricey ? monthlyOf(pricey) : null;
  return pricey && monthly !== null
    ? {
        shape: pricey.shape,
        overBudgetTo: Math.ceil(input.fleet.committedMonthlyEur + monthly),
      }
    : null;
}

/**
 * Never mix architectures in a fleet: where it does not say what it runs on,
 * the x86 machines come first and an arm one is left only where no x86 one is.
 */
export function x86FirstWhereUnknown<
  T extends { fact?: Pick<ShapeFact, 'architecture'> | null },
>(input: Pick<LadderInput, 'architecture'>, candidates: T[]): T[] {
  if (input.architecture) return candidates;
  const x86 = candidates.filter((c) => c.fact?.architecture !== 'arm');
  return x86.length ? x86 : candidates;
}
