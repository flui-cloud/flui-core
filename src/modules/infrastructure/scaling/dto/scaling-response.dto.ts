import { ApiProperty } from '@nestjs/swagger';
import { Sensitivity } from '../../../mask/decorators/sensitivity.decorator';
import { ScalingModeKind } from '../scaling-consequence';
import { COST_SCENARIO_KINDS, CostScenarioKind } from '../cost-scenarios.core';
import { GiveBackReasonKind } from '../engine/give-back.core';
import {
  CandidateOutcome,
  DecisionOutcome,
  PLACEMENT_STRATEGIES,
  PlacementStrategy,
  ProvisionMode,
  ScalingForce,
  StandingOrderKind,
} from '../scaling.core';

export class ProviderScalingCapabilityDto {
  @ApiProperty({ example: 'hetzner' })
  provider: string;

  @ApiProperty({
    description: 'Flui can create a server through the provider API',
  })
  canProvision: boolean;

  @ApiProperty({
    description: 'There is a list of shapes to read, with prices',
  })
  hasCatalogue: boolean;

  @ApiProperty({
    enum: ['hourly', 'monthly', 'none'],
    description: '`none` means Flui never sees a bill for these machines',
  })
  billing: 'hourly' | 'monthly' | 'none';
}

export class ScalingBoundsResponseDto {
  @ApiProperty({ description: 'The floor, held now and always' })
  min: number;

  @ApiProperty({
    description:
      'The target, approached opportunistically. Being below it buys nothing now.',
  })
  desired: number;

  @ApiProperty({ description: 'How far urgency may reach right now' })
  max: number;
}

export class ScalingLimitsResponseDto {
  @ApiProperty()
  hourlyBillingOnly: boolean;

  @ApiProperty({
    nullable: true,
    description:
      "An amount in the group's `currency`, not a node count. Null is no ceiling, not zero.",
  })
  maxMonthlyCost: number | null;
}

export class NodeRequirementResponseDto {
  @ApiProperty({ example: '2' })
  cpu: string;

  @ApiProperty({ example: '8Gi' })
  memory: string;
}

/** What the availability catalogue knows, and how old the knowing is. */
export class AvailabilityOutlookDto {
  @ApiProperty({ enum: ['available', 'limited', 'sold-out', 'recovered'] })
  state: 'available' | 'limited' | 'sold-out' | 'recovered';

  @ApiProperty({ type: [String] })
  upIn: string[];

  @ApiProperty({ type: [String] })
  downIn: string[];

  @ApiProperty({ nullable: true })
  sinceHours: number | null;

  @ApiProperty({
    nullable: true,
    description:
      'Age of the catalogue reading. Always carried: a cache passed off as a live reading is the one thing this must never do.',
  })
  ageSeconds: number | null;
}

export class DrainBlockerDto {
  @ApiProperty({
    enum: [
      'dedicated-app',
      'bound-volume',
      'no-controller',
      'disruption-budget',
      'not-evictable',
      'is-master',
    ],
  })
  kind: string;

  @ApiProperty()
  what: string;

  @ApiProperty()
  fix: string;
}

export class DrainCheckDto {
  @ApiProperty()
  ok: boolean;

  @ApiProperty({ type: [DrainBlockerDto] })
  blockers: DrainBlockerDto[];

  @ApiProperty({ type: [String] })
  cleared: string[];
}

export class StandingOrderResponseDto {
  @ApiProperty({ enum: ['expand', 'replace'] })
  kind: StandingOrderKind;

  @ApiProperty()
  shape: string;

  @ApiProperty()
  region: string;

  @ApiProperty()
  wanted: number;

  @ApiProperty({
    nullable: true,
    description: 'Always null when kind is expand',
  })
  replaces: string | null;

  /**
   * Null until a catalogue is read: what the market says about this shape is
   * not a property of the group, and storing a copy of it would age.
   */
  @ApiProperty({ type: AvailabilityOutlookDto, nullable: true })
  outlook: AvailabilityOutlookDto | null;

  /**
   * Null on an expansion — nothing is drained, so there is nothing to check —
   * and null on a replacement until the feasibility check exists to answer it.
   */
  @ApiProperty({ type: DrainCheckDto, nullable: true })
  drainable: DrainCheckDto | null;
}

/**
 * Whether anything this group decides would reach a provider, and why not.
 *
 * Separate from `capability.canProvision` on purpose: that says what the
 * *provider* permits, and a group set only to decide would otherwise read as
 * one that buys.
 */
export class ScalingModeDto {
  @ApiProperty({
    enum: ['automatic', 'manual', 'alarm-only'],
    description:
      '`alarm-only` where the provider has no create API, whatever the group says',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  mode: ScalingModeKind;

  @ApiProperty({
    example: 'Manual — Flui does not buy',
    description:
      'The mode in the same words on every surface: "Manual — Flui does not buy", "Automatic — buys up to 3 nodes (spending ceiling €30/mo)", "Alarm only — Flui cannot buy on contabo"',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  label: string;

  @ApiProperty({
    description:
      'True where a person may expect scaling that will not happen: a group Flui could buy for, set to manual',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  attention: boolean;
}

export class ScalingActuationDto extends ScalingModeDto {
  @ApiProperty({
    description: 'Whether a decision by this group would reach a provider',
  })
  acts: boolean;

  @ApiProperty({
    description: 'What stands between this group and a purchase, in one line',
  })
  says: string;
}

export class PurchaseHoldDto {
  @ApiProperty({
    description: 'When the purchase that holds buying back failed',
  })
  failedAt: string;

  @ApiProperty({
    nullable: true,
    description: 'What the provider or Flui said',
  })
  error: string | null;

  @ApiProperty({
    nullable: true,
    description:
      'Set when the hold ends by itself at this time: the machine was sold out and nothing was created, or it never joined and is given back. Null means it holds until a person asks to try again.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  until: string | null;

  @ApiProperty({
    nullable: true,
    enum: ['sold-out', 'did-not-join'],
    description: 'Why a hold that ends by itself started. Null on any other.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  cause: 'sold-out' | 'did-not-join' | null;
}

export class DecisionOperationDto {
  @ApiProperty({
    description:
      'GET /infrastructure/operations/:id for the whole record, /log for the node install log',
  })
  id: string;

  @ApiProperty({
    enum: ['pending', 'running', 'completed', 'failed', 'cancelled'],
  })
  state: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled';

  @ApiProperty({ description: '0–100' })
  progress: number;

  @ApiProperty({ nullable: true, description: 'What it is doing, or last did' })
  step: string | null;

  @ApiProperty({ nullable: true, description: 'Why it failed' })
  error: string | null;

  @ApiProperty({ nullable: true })
  finishedAt: string | null;
}

export class PurchaseInFlightDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ description: 'The decision that ordered it' })
  decisionId: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ example: '2026-09-25T13:35:00.000Z' })
  decidedAt: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ nullable: true })
  shape: string | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ nullable: true })
  region: string | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    enum: ['buying', 'joined', 'failed'],
    description:
      '`buying` while the operation runs; `joined` for a while after it completed; `failed` until the group is let buy again',
  })
  state: 'buying' | 'joined' | 'failed';

  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  @ApiProperty({
    description:
      'One line: "Buying cx23 in fsn1 — installing (60%)", "cx23 in fsn1 joined at 13:37, 2 min after it was ordered"',
  })
  says: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ type: DecisionOperationDto })
  operation: DecisionOperationDto;
}

export class NodePriceDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ example: 'DEV1-M' })
  shape: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ example: 'fr-par-1' })
  region: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    nullable: true,
    description:
      'An amount in `currency`. Null where the provider publishes no hourly price',
  })
  hourlyEur: number | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    description:
      'An amount in `currency`. The provider monthly price, or hourly × 730 where it publishes none',
  })
  monthlyEur: number;
}

export class CostScenarioDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ enum: COST_SCENARIO_KINDS })
  kind: CostScenarioKind;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ example: 'At the maximum (5 nodes) 4 hours a day' })
  label: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    nullable: true,
    description:
      'An amount in `currency`. With the cheapest machine on the list. Null where it cannot be priced (a peak with no hourly price).',
  })
  lowEur: number | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    nullable: true,
    description:
      'An amount in `currency`. With the dearest machine on the list',
  })
  highEur: number | null;
}

export class SpendingCeilingDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    nullable: true,
    description:
      'An amount in `currency`. The spending ceiling a month, null when none is set',
  })
  monthlyEur: number | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    nullable: true,
    description:
      'About how many nodes of the dearest machine the ceiling lets the fleet reach',
  })
  nodesWithin: number | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    description:
      'True where the ceiling stops buying before the node maximum is reached',
  })
  stopsBeforeMax: boolean;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ description: 'The ceiling said in one line' })
  says: string;
}

/**
 * What the node limits cost, from the provider's own prices: scenarios from
 * the minimum to the maximum, and where the spending ceiling sits under them.
 */
export class ScalingCostDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    example: 'EUR',
    description: 'The currency of every amount here, `*Eur` fields included',
  })
  currency: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    description:
      'False where no price could be read or none is published: no figure below is then invented',
  })
  priced: boolean;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    example:
      "Priced on DEV1-M (€0.0198/h, €14.45 a month), the provider's list price.",
  })
  says: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ type: NodePriceDto, nullable: true })
  cheapest: NodePriceDto | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ type: NodePriceDto, nullable: true })
  dearest: NodePriceDto | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    type: [String],
    description: 'Machines on the list with no published price, left out',
  })
  unpricedShapes: string[];

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ type: [CostScenarioDto] })
  scenarios: CostScenarioDto[];

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ type: SpendingCeilingDto })
  ceiling: SpendingCeilingDto;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    nullable: true,
    description:
      'An amount in `currency`. A spending ceiling that covers the worst case, so it only stops a runaway',
  })
  suggestedCeilingEur: number | null;
}

export class ScalingGroupResponseDto {
  @ApiProperty()
  id: string;

  @ApiProperty()
  name: string;

  @ApiProperty()
  clusterId: string;

  @ApiProperty()
  clusterName: string;

  @ApiProperty()
  provider: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    example: 'EUR',
    description:
      'The currency the provider of the cluster publishes: every price of the group, and `limits.maxMonthlyCost`, are in it',
  })
  currency: string;

  @ApiProperty({ type: ProviderScalingCapabilityDto })
  capability: ProviderScalingCapabilityDto;

  @ApiProperty({
    type: [String],
    nullable: true,
    description:
      'The regions a node bought for this cluster could actually join it ' +
      'from, or null where geography fences nothing — an unknown provider, a ' +
      'global network, or one Flui builds itself. A property of the network ' +
      'this cluster was given, not of what its provider sells: a machine can ' +
      'be on offer somewhere its private network cannot be reached from.',
  })
  buyableRegions: string[] | null;

  @ApiProperty({ type: ScalingBoundsResponseDto })
  bounds: ScalingBoundsResponseDto;

  @ApiProperty({ type: [String] })
  regions: string[];

  @ApiProperty({ type: [String], description: 'In order of preference' })
  shapes: string[];

  @ApiProperty({ enum: PLACEMENT_STRATEGIES })
  strategy: PlacementStrategy;

  @ApiProperty({
    description:
      'How long an app must be stuck before this buys. Never a wait for a cheaper machine.',
  })
  settleSeconds: number;

  @ApiProperty({
    nullable: true,
    description:
      'Percent of memory in use at which this group adds a node, even with nothing waiting. Null is off.',
  })
  memoryTriggerPercent: number | null;

  @ApiProperty({ type: ScalingLimitsResponseDto })
  limits: ScalingLimitsResponseDto;

  @ApiProperty({ enum: ['automatic', 'manual'] })
  provision: ProvisionMode;

  @ApiProperty({ type: [StandingOrderResponseDto] })
  standingOrders: StandingOrderResponseDto[];

  @ApiProperty({ type: ScalingActuationDto })
  acts: ScalingActuationDto;

  @ApiProperty({
    type: NodeRequirementResponseDto,
    nullable: true,
    description: 'What a machine must hold, where no catalogue names shapes',
  })
  requirement: NodeRequirementResponseDto | null;

  @ApiProperty({
    type: PurchaseHoldDto,
    nullable: true,
    description:
      'Set while a failed purchase holds this group back: nothing more is bought until someone asks it to try again (POST /infrastructure/scaling-groups/:id/retry-purchase) or a later purchase goes through.',
  })
  purchaseHeld: PurchaseHoldDto | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    type: PurchaseInFlightDto,
    nullable: true,
    description:
      'The last purchase this group ordered, while it is on its way and for 30 minutes after it joined or failed. Null when nothing was bought lately.',
  })
  purchase: PurchaseInFlightDto | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    type: ScalingCostDto,
    description:
      'What the node limits cost with the provider prices, from the minimum to the maximum, and where the spending ceiling sits',
  })
  cost: ScalingCostDto;
}

export class ConsideredCandidateDto {
  @ApiProperty({ nullable: true })
  shape: string | null;

  @ApiProperty({ nullable: true })
  region: string | null;

  @ApiProperty({ description: 'An amount in `currency`', nullable: true })
  hourlyEur: number | null;

  @ApiProperty({
    enum: [
      'would-buy',
      'unavailable',
      'does-not-fit',
      'over-budget',
      'refused-by-limit',
      'alert',
    ],
  })
  outcome: CandidateOutcome;

  @ApiProperty({ required: false })
  note?: string;
}

export class ScalingDecisionResponseDto {
  @ApiProperty()
  id: string;

  @ApiProperty({ example: '2026-08-27T02:14:00.000Z' })
  at: string;

  @ApiProperty({ enum: ['urgency', 'opportunity'] })
  force: ScalingForce;

  @ApiProperty({
    enum: ['added', 'replaced', 'removed', 'declined', 'alerted', 'changed'],
  })
  outcome: DecisionOutcome;

  @ApiProperty({ description: 'What it saw' })
  saw: string;

  @ApiProperty({ description: 'What it did, or would have done' })
  did: string;

  @ApiProperty({
    description: 'Why — and on a decline this is the whole content',
  })
  why: string;

  @ApiProperty({
    nullable: true,
    description: 'The sentence addressed to a person, on an alarm',
  })
  asks: string | null;

  @ApiProperty({ nullable: true })
  shape: string | null;

  @ApiProperty({ nullable: true })
  region: string | null;

  @ApiProperty({ description: 'An amount in `currency`', nullable: true })
  hourlyEur: number | null;

  @ApiProperty({
    type: [ConsideredCandidateDto],
    description: 'What it did not choose, and why each one lost',
  })
  considered: ConsideredCandidateDto[];

  @ApiProperty({
    type: DecisionOperationDto,
    nullable: true,
    description:
      'The purchase or removal this decision started, as it stands now. Null where the decision started nothing.',
  })
  operation: DecisionOperationDto | null;

  @ApiProperty({
    required: false,
    description:
      'With collapse=true: how many identical decisions in a row this one stands for (1 when it stands alone)',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  repeats?: number;

  @ApiProperty({
    required: false,
    description:
      'With collapse=true and repeats above 1: when the first of them was taken; `at` is the latest',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  since?: string;
}

/**
 * A decision read from the cluster rather than from one of its groups, so it
 * has to say which group took it.
 */
export class ClusterScalingDecisionDto extends ScalingDecisionResponseDto {
  @ApiProperty()
  groupId: string;

  @ApiProperty({ description: 'The name the group carries on this cluster' })
  groupName: string;
}

export class GiveBackItemDto {
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  @ApiProperty({
    description: 'The application, or the workload when Flui did not deploy it',
  })
  label: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ type: String, nullable: true })
  applicationId: string | null;
}

export class GiveBackReasonDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    enum: [
      'data-on-node',
      'not-restarted',
      'no-interruption',
      'placed-by-machine',
      'master',
      'server',
      'copies',
      'runs-flui-api',
    ],
  })
  kind: GiveBackReasonKind;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ example: 'Keep their data on this machine' })
  title: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ description: 'What would let the node go back' })
  fix: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ type: [GiveBackItemDto] })
  items: GiveBackItemDto[];
}

/** What stands between a fleet above its target and the bill going down. */
export class GiveBackAlarmDto {
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  @ApiProperty({
    type: String,
    nullable: true,
    description: 'The node that would go back',
  })
  node: string | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ description: 'Nodes the fleet has now' })
  nodes: number;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ description: 'The target the group rests at' })
  target: number;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    type: Number,
    nullable: true,
    description:
      'An amount in `currency`. What the node costs a month at list price; null when it carries no price',
  })
  monthlyEur: number | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    description:
      'The target that closes the alarm by keeping the node: the fleet as it is',
  })
  keepNodes: number;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ example: '5 applications keep their data on it' })
  says: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ type: [GiveBackReasonDto] })
  reasons: GiveBackReasonDto[];
}

/**
 * An alarm still standing, meaning the last thing the group decided was to ask
 * for a person.
 *
 * It is the group's current state and not an event waiting to be answered by
 * another one: the next decision replaces it, whether that is a machine arriving
 * or the decline written once somebody attached one by hand. An alarm that could
 * only be cleared by an outcome nothing produces would stand for good on exactly
 * the providers this surface exists for.
 */
export class OpenAlarmDto {
  @ApiProperty({ description: 'When the group last asked for a person' })
  since: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ description: 'The group that raised it' })
  groupId: string;

  @ApiProperty({
    description: 'What it asks for, in terms this cluster can be given',
  })
  asks: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    enum: ['purchase', 'give-back'],
    description:
      'purchase: the group needs a machine it cannot get. give-back: the fleet is above its target and the node that would go back cannot be emptied.',
  })
  kind: 'purchase' | 'give-back';

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ type: GiveBackAlarmDto, nullable: true })
  giveBack: GiveBackAlarmDto | null;
}

/** A group named in the row of its cluster, so a second one is never invisible. */
export class ClusterScalingGroupRefDto {
  @ApiProperty()
  id: string;

  @ApiProperty()
  name: string;

  @ApiProperty({ enum: ['automatic', 'manual'] })
  provision: ProvisionMode;

  @ApiProperty({ type: ScalingBoundsResponseDto })
  bounds: ScalingBoundsResponseDto;
}

export class ClusterScalingRowDto {
  @ApiProperty()
  clusterId: string;

  @ApiProperty()
  clusterName: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    example: 'EUR',
    description:
      'The currency of `monthlyEur`, `monthlyCap` and every price of this cluster',
  })
  currency: string;

  @ApiProperty({ type: ProviderScalingCapabilityDto })
  capability: ProviderScalingCapabilityDto;

  @ApiProperty({
    nullable: true,
    description: 'Null when no group is configured',
  })
  groupId: string | null;

  @ApiProperty({
    description:
      'How many groups this cluster holds. The row names the first; the count is what keeps a second one from being invisible.',
  })
  groupCount: number;

  @ApiProperty({
    type: [ClusterScalingGroupRefDto],
    description:
      'Every group on this cluster, in the order they were written. Carried in the row because a count alone leaves a second group unnamed until somebody fetches again — and one call has to answer what is on this cluster.',
  })
  groups: ClusterScalingGroupRefDto[];

  @ApiProperty({ type: ScalingBoundsResponseDto, nullable: true })
  bounds: ScalingBoundsResponseDto | null;

  @ApiProperty()
  nodes: number;

  @ApiProperty({
    nullable: true,
    description:
      'An amount in `currency`. What the fleet commits to a month, over the nodes that carry a price. Null where Flui has no bill to show: the operator’s own machines, permanently, and any fleet where no node carries a price yet. Never 0 for either — a zero would read as free. Where `unpricedNodes` is not 0 this is a floor, not the bill.',
  })
  monthlyEur: number | null;

  @ApiProperty({
    description:
      'Nodes contributing nothing to `monthlyEur` because no price is known for them. A partially priced fleet must not read as cheap, so the count travels beside the figure rather than the rest being quietly summed.',
  })
  unpricedNodes: number;

  @ApiProperty({ description: 'An amount in `currency`', nullable: true })
  monthlyCap: number | null;

  @ApiProperty({
    nullable: true,
    description:
      'Pods the scheduler could not place, as the last pass saw them. Null is "no group of this cluster could get an answer" — never 0, which would report calm during an outage.',
  })
  pendingPods: number | null;

  @ApiProperty({
    description:
      'Whether any group of this cluster is set to act, not merely to decide. False beside a provider Flui can buy from is the case worth naming: the provider allows a purchase that no group here will make.',
  })
  acts: boolean;

  @ApiProperty({
    type: ScalingModeDto,
    nullable: true,
    description:
      "The first group's mode, as its own page says it. Null with no group.",
  })
  @Sensitivity(Sensitivity.PUBLIC)
  mode: ScalingModeDto | null;

  @ApiProperty()
  openOrders: number;

  @ApiProperty({ description: 'Standing orders held back by a refused drain' })
  blockedOrders: number;

  @ApiProperty({ type: OpenAlarmDto, nullable: true })
  openAlarm: OpenAlarmDto | null;

  @ApiProperty({ nullable: true })
  lastDecisionAt: string | null;

  @ApiProperty({
    nullable: true,
    description: 'The one line that has to read from across the room',
  })
  needsPerson: string | null;
}

export class DrainMoveDto {
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  @ApiProperty({
    description:
      'The application, or the component when Flui did not deploy it',
  })
  what: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    description: 'Part of Flui itself rather than something a person deployed',
  })
  system: boolean;
}

/** What saving new node limits would do to the machines. */
export class ScalingRemovalPreviewDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty()
  removes: boolean;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty()
  fleet: number;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    description: 'The resting point: the larger of the target and the floor',
  })
  target: number;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ description: 'How many machines would leave, one at a time' })
  leaving: number;

  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  @ApiProperty({ type: String, nullable: true })
  node: string | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ type: String, nullable: true })
  shape: string | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ description: 'Whether the first removal could start now' })
  proceeds: boolean;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    description: "A control cluster's master takes apps again first",
  })
  opensMaster: boolean;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ type: [DrainMoveDto] })
  moves: DrainMoveDto[];

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ type: [GiveBackReasonDto] })
  waitsFor: GiveBackReasonDto[];

  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  @ApiProperty({ description: 'The whole answer in one line' })
  sentence: string;

  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  @ApiProperty({
    description:
      'The same without the list of what moves, for a screen that lists it apart',
  })
  headline: string;
}

/** Read by the person deciding a purchase an agent asked for: one machine, one price. */
export class NextPurchaseDto {
  @ApiProperty({ example: 'cx33', nullable: true, type: String })
  server: string | null;

  @ApiProperty({ example: 'fsn1', nullable: true, type: String })
  region: string | null;

  @ApiProperty({
    example: '€8.99 a month (€0.0144/h)',
    nullable: true,
    type: String,
    description:
      'The provider’s list price. Null when nothing is to be added, or when the provider publishes no price.',
  })
  price: string | null;

  @ApiProperty({
    example: '2 apps with nowhere to run, waiting for 31s.',
    description: 'What makes the group propose it, or why it proposes nothing',
  })
  reason: string;
}
