/**
 * The vocabulary of a scaling group, in one place because four surfaces spell
 * it: the entity, the request validators, the response shapes and the tests.
 */

export const PLACEMENT_STRATEGIES = [
  'cheapest',
  'closest',
  'roomiest',
  'uniform',
  'spread',
] as const;

/**
 * How to choose among the shapes that *already fit*.
 *
 * "It fits" is not one of them. A shape that cannot hold the pending pod is not
 * a candidate at all — were fitting a preference, `cheapest` would pick the
 * shape that helps nobody and the pod would still be waiting after the money
 * was spent.
 */
export type PlacementStrategy = (typeof PLACEMENT_STRATEGIES)[number];

/**
 * The most nodes any one cluster may hold, floor and ceiling alike.
 *
 * Bounds count every node including the master, and the master can never be
 * removed, so one is the smallest a live cluster can be. The same pair of
 * numbers is written through two doors — the cluster route and the group
 * route — and they agreed on twenty long before one of them stopped saying so.
 */
export const MIN_FLEET_NODES = 1;
export const MAX_FLEET_NODES = 20;

export interface FleetBounds {
  min: number;
  desired: number;
  max: number;
}

/**
 * The bounds once a person asks for `min` nodes: floor and target both move
 * there, and the ceiling never sits below them. This is what "one node more"
 * and "one node fewer" mean on a group.
 */
export function boundsAtFloor(bounds: FleetBounds, min: number): FleetBounds {
  return { min, desired: min, max: Math.max(bounds.max, min) };
}

export const PROVISION_MODES = ['automatic', 'manual'] as const;
export type ProvisionMode = (typeof PROVISION_MODES)[number];

/**
 * The limits are in nodes; the spending ceiling is the safety net under them,
 * and an automatic group without one is stored as it was written and buys
 * nothing on its own.
 */
export function buysOnItsOwn(group: {
  provision: ProvisionMode;
  maxMonthlyCost: number | null;
}): boolean {
  return (
    group.provision === 'automatic' &&
    group.maxMonthlyCost !== null &&
    group.maxMonthlyCost > 0
  );
}

export const NO_MONEY_CEILING =
  'This group is set to automatic but has no spending ceiling, so it adds nothing on its own. The ceiling is the safety net checked before every node it adds: set one to let it add nodes, or approve adding this one node.';

export const STANDING_ORDER_KINDS = ['expand', 'replace'] as const;

/**
 * `expand` is the common one: a purchase and nothing else. `replace` is that
 * same purchase **plus a drain** — two nodes alive at once, a step that can
 * fail halfway, and a feasibility question the other does not have.
 */
export type StandingOrderKind = (typeof STANDING_ORDER_KINDS)[number];

/**
 * `person` is not a force on the fleet: it is a row that says a person changed
 * the rules the engine decides under, so a later purchase can be read against
 * the rules it was made with. `fleet` is not a decision either: it is what
 * happened to a machine afterwards — ordered by hand, joined, failed, emptied,
 * deleted — whoever asked for it.
 */
export const SCALING_FORCES = [
  'urgency',
  'opportunity',
  'person',
  'fleet',
] as const;
export type ScalingForce = (typeof SCALING_FORCES)[number];

/** Rows the engine did not decide, which its "what did I last say" readers skip. */
export const NOT_ENGINE_FORCES: ScalingForce[] = ['person', 'fleet'];

export const NODE_EVENTS = [
  'node-ordered',
  'node-joined',
  'purchase-failed',
  'node-drained',
  'node-removed',
] as const;
export type NodeEvent = (typeof NODE_EVENTS)[number];

export const DECISION_OUTCOMES = [
  'added',
  'replaced',
  'removed',
  'declined',
  'alerted',
  'changed',
  ...NODE_EVENTS,
] as const;
export type DecisionOutcome = (typeof DECISION_OUTCOMES)[number];

/** Everything that says a machine came or went, decided or done. */
export const NODE_OUTCOMES: DecisionOutcome[] = [
  'added',
  'replaced',
  'removed',
  ...NODE_EVENTS,
];

export const CANDIDATE_OUTCOMES = [
  'would-buy',
  'unavailable',
  'does-not-fit',
  'over-budget',
  'refused-by-limit',
  'alert',
] as const;

/**
 * `refused-by-limit` is separate from `over-budget`: the shape is available and
 * affordable and the group's own rules exclude it anyway. From the outside that
 * looks exactly like an outage unless it is said in different words.
 */
export type CandidateOutcome = (typeof CANDIDATE_OUTCOMES)[number];

/** What a standing order is *configured* as, before anything looks at a market. */
/** A standing order's region when any region the group may buy in will do. */
export const ANY_REGION = 'any';

export interface StandingOrderConfig {
  kind: StandingOrderKind;
  shape: string;
  /** A region, or `any`: the first region of the group that sells the shape. */
  region: string;
  /** How many are still wanted, to reach the target patiently. */
  wanted: number;
  /** The node it would drain and remove. Always null when kind is `expand`. */
  replaces: string | null;
}

/** What a machine has to hold, where there is no catalogue to name a shape from. */
export interface NodeRequirement {
  cpu: string;
  memory: string;
}

/** A rung walked past, kept so a decision can say what it did *not* choose. */
export interface ConsideredCandidate {
  shape: string | null;
  region: string | null;
  hourlyEur: number | null;
  outcome: CandidateOutcome;
  note?: string;
}

/**
 * What a decision would actually do to the fleet, where it would do anything.
 *
 * The seam between deciding and acting, and the reason it is an object rather
 * than a flag: everything needed to spend money is here, and the engine never
 * holds anything that could spend it. Null on every decision that concludes in
 * words, which is most of them and all of them on a provider Flui cannot buy
 * from.
 */
export interface ScalingIntent {
  kind: 'add' | 'replace' | 'remove';
  shape: string | null;
  region: string | null;
  hourlyEur: number | null;
  /** The node to drain and remove. Null on `add`. */
  node: string | null;
  /**
   * True where removing this node is the second half of a replacement rather
   * than a fleet that overshot.
   *
   * The two look identical afterwards — one node fewer — and they are not the
   * same event: one completes something a person asked for, the other undoes an
   * overshoot. Without this the decision log spells both `removed`, and
   * `replaced` is a word the vocabulary has and nothing ever writes.
   */
  completesReplacement?: boolean;
  /** True where the node was bought and never became part of the cluster. */
  neverJoined?: boolean;
  /**
   * True on a purchase past the target for work that keeps nothing on disk. No
   * app with a disk of its own is ever placed there, so it can always go back.
   */
  temporary?: boolean;
  /** What the fleet already commits. A floor wherever `unpricedNodes` is not 0. */
  fleetMonthlyEur: number;
  unpricedNodes: number;
  fleetNodes: number;
}

/** Below, a machine is half empty; above, it is out of memory before help arrives. */
export const MEMORY_TRIGGER_RANGE = { min: 50, max: 95 };
