import { money } from '../../infrastructure/clusters/costs/provider-billing';
import { z } from 'zod';
import {
  MAX_FLEET_NODES,
  MIN_FLEET_NODES,
  PLACEMENT_STRATEGIES,
} from '../../infrastructure/scaling/scaling.core';
import { MCP_SCOPE } from '../constants/mcp-scopes';
import {
  McpToolContext,
  ToolDef,
  coerceBoolean,
  coerceNumber,
  defineTool,
  resolveClusterId,
} from './mcp-tool.util';
import type { ScalingRemovalPreviewDto as RemovalDto } from '../../infrastructure/scaling/dto/scaling-response.dto';
import {
  scalingConsequenceOf,
  ScalingGroupAuthorityFacts,
} from '../../infrastructure/scaling/scaling-consequence';

/**
 * The scaling group, as much of it as a model can be trusted with.
 *
 * ── Where the pause lives ──────────────────────────────────────────────────
 *
 * Not here. `scaling_group_set` calls the API as the caller's own principal and
 * meets `ActionCycleGuard` on the way in, because
 * `POST /infrastructure/clusters/:clusterId/scaling-groups` and
 * `PATCH /infrastructure/scaling-groups/:id` declare `@ActionCycle`. A
 * confirmation this file performed would be a control the same credential skips
 * with `curl`, and the credential is what says an agent is acting.
 *
 * What the group is, is money: a ceiling on how large a cluster may become and
 * on what it may spend with nobody in the room. That is why the sentence a
 * person answers carries the figure, derived from the bounds and the limits in
 * the very body being proposed — see `scaling-consequence.ts`, which the route's
 * clause and the tools below both read, so "what did I agree to" has one answer.
 *
 * ── The asymmetry, in the tools rather than in a document ───────────────────
 *
 * Capability is read from `canProvision` and `hasCatalogue` and **never from the
 * provider's name**. Half the providers cannot buy a server at all, and for them
 * an autoscaler is not a lesser autoscaler: it is an alarm, which is the
 * contribution an agent is best at. Every projection below carries the sentence
 * that says which of the three worlds the caller is in, so a model does not
 * offer to buy where nothing can be bought — a tool that proposes to scale a
 * cluster that cannot scale is worse than no tool.
 *
 * ── Why `scaling_why` is here at all ────────────────────────────────────────
 *
 * Because the question anybody actually asks an autoscaler is *why did you not
 * scale*, and the answer is a decline. The declines and the alarms are the
 * decisions, not the noise around them, so nothing below filters them out and
 * the projection counts them first.
 */

const enc = encodeURIComponent;

const CLUSTER_ID = z
  .string()
  .optional()
  .describe(
    'Cluster id. Optional when the installation has exactly one cluster.',
  );

interface CapabilityDto {
  provider: string;
  canProvision: boolean;
  hasCatalogue: boolean;
  billing: 'hourly' | 'monthly' | 'none';
}

interface BoundsDto {
  min: number;
  desired: number;
  max: number;
}

interface DrainCheckDto {
  ok: boolean;
  blockers: Array<{ kind: string; what: string; fix: string }>;
  cleared: string[];
}

interface StandingOrderDto {
  kind: string;
  shape: string;
  region: string;
  wanted: number;
  replaces: string | null;
  drainable: DrainCheckDto | null;
}

/**
 * Whether a decision by this group would reach a provider, and what stands in
 * the way when it would not.
 *
 * Optional because an installation one build behind does not send it, and a
 * missing block must not be read as either answer.
 */
interface ActuationDto {
  acts: boolean;
  says: string;
}

interface GroupDto extends ScalingGroupAuthorityFacts {
  id: string;
  name: string;
  clusterId: string;
  clusterName: string;
  provider: string;
  capability: CapabilityDto;
  bounds: BoundsDto;
  regions: string[];
  shapes: string[];
  strategy: string;
  settleSeconds: number;
  memoryTriggerPercent?: number | null;
  limits: { hourlyBillingOnly: boolean; maxMonthlyCost: number | null };
  provision: 'automatic' | 'manual';
  acts?: ActuationDto;
  standingOrders: StandingOrderDto[];
  requirement: { cpu: string; memory: string } | null;
  purchaseHeld?: {
    failedAt: string;
    error: string | null;
    until?: string | null;
  } | null;
  purchase?: { state: string; says: string; operation: { id: string } } | null;
  cost?: CostDto;
}

interface CostDto {
  currency?: string;
  priced: boolean;
  says: string;
  unpricedShapes: string[];
  scenarios: Array<{
    kind: string;
    label: string;
    lowEur: number | null;
    highEur: number | null;
  }>;
  ceiling: {
    monthlyEur: number | null;
    nodesWithin: number | null;
    stopsBeforeMax: boolean;
    says: string;
  };
  suggestedCeilingEur: number | null;
}

const COST_NOTE =
  'The limits are in NODES; money is their consequence. Every amount, and the ceiling, is in `currency` (the fields named `eur` too): say that currency and never convert. `scenarios` price them with the provider list prices, from always at the minimum to the maximum all month (`lowEur` with the cheapest machine on the list, `highEur` with the dearest; null is a figure that cannot be priced, never 0). `ceiling` is the SPENDING CEILING, a safety net the engine checks before every node it adds and never passes: relay `ceiling.says`, and when `stopsBeforeMax` is true say that the ceiling, not the node maximum, will stop the fleet. `suggestedCeilingEur` covers the worst case; propose it only as a suggestion the person confirms. `priced: false` means no price is published or none could be read: say so, never estimate one.';

function eurRange(
  low: number | null,
  high: number | null,
): number | { from: number; to: number } | null {
  if (low === null || high === null) return null;
  return low === high ? low : { from: low, to: high };
}

/** The cost reading, as figures a model can relay without doing sums of its own. */
function costView(cost: CostDto | undefined): Record<string, unknown> | null {
  if (!cost || !Array.isArray(cost.scenarios)) return null;
  return {
    currency: cost.currency,
    priced: cost.priced,
    says: cost.says,
    scenarios: cost.scenarios.map((s) => ({
      scenario: s.label,
      eurPerMonth: eurRange(s.lowEur, s.highEur),
    })),
    unpricedShapes: cost.unpricedShapes ?? [],
    spendingCeiling: cost.ceiling,
    suggestedCeilingEur: cost.suggestedCeilingEur,
    means: COST_NOTE,
  };
}

interface DecisionDto {
  id: string;
  at: string;
  force: 'urgency' | 'opportunity';
  outcome: string;
  saw: string;
  did: string;
  why: string;
  asks: string | null;
  shape: string | null;
  region: string | null;
  hourlyEur: number | null;
  considered: Array<{
    shape: string | null;
    region: string | null;
    hourlyEur: number | null;
    outcome: string;
    note?: string;
  }>;
  operation?: {
    id: string;
    state: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled';
    progress: number;
    step: string | null;
    error: string | null;
    finishedAt: string | null;
  } | null;
}

/** A decision read from the cluster carries the group that took it. */
interface ClusterDecisionDto extends DecisionDto {
  groupId: string;
  groupName: string;
}

interface GroupRefDto {
  id: string;
  name: string;
  provision: 'automatic' | 'manual';
  bounds: BoundsDto;
}

interface RowDto {
  clusterId: string;
  clusterName: string;
  capability: CapabilityDto;
  groupId: string | null;
  groupCount: number;
  groups: GroupRefDto[];
  bounds: BoundsDto | null;
  nodes: number;
  currency?: string;
  monthlyEur: number | null;
  unpricedNodes: number;
  monthlyCap: number | null;
  /** Null is "no group of this cluster could get an answer", never 0. */
  pendingPods: number | null;
  /** Whether any group here would actually reach the provider. */
  acts?: boolean;
  mode?: { label: string } | null;
  openOrders: number;
  blockedOrders: number;
  openAlarm: OpenAlarm | null;
  lastDecisionAt: string | null;
  needsPerson: string | null;
}

interface OpenAlarm {
  since: string;
  groupId?: string;
  asks: string;
  kind?: 'purchase' | 'give-back';
  giveBack?: {
    node: string | null;
    nodes: number;
    target: number;
    monthlyEur: number | null;
    keepNodes: number;
    says?: string;
    reasons: {
      kind: string;
      title: string;
      fix: string;
      items: { label: string; applicationId: string | null }[];
    }[];
  } | null;
}

/**
 * What a model may offer for an open alarm. A give-back alarm is about a node
 * too many, and the purchase remedies (a higher ceiling, another shape) would
 * make the bill it is about larger.
 */
function alarmNote(alarm: OpenAlarm | null, currency = 'EUR'): string | null {
  if (!alarm) return null;
  const back = alarm.kind === 'give-back' ? alarm.giveBack : null;
  if (!back) {
    return 'The group needs a machine it cannot get. Read scaling_preview for what blocks adding a node and the ways out it computes.';
  }
  const cost =
    back.monthlyEur === null
      ? ''
      : ` (about ${money(back.monthlyEur, currency)} a month)`;
  return `No node is being added: the fleet has ${back.nodes} nodes against a target of ${back.target}, and ${back.node ?? 'the node that would be removed'}${cost} cannot be emptied. Relay \`giveBack.reasons\` by application, with each reason's fix. Two ways out: keep the node by setting the group's \`bounds.desired\` to ${back.keepNodes} with scaling_group_set, or clear the reasons. Never propose raising the spending ceiling or adding a shape for this alarm.`;
}

/**
 * The one sentence that decides what a model may offer here.
 *
 * Three worlds, told apart by two flags and never by a name: Flui buys; Flui
 * cannot buy but a catalogue names a shape and a price for a person to buy; no
 * catalogue exists and never will, so the most that can be said is what the
 * machine has to hold.
 */
function capabilityNote(capability: CapabilityDto): string {
  if (capability.canProvision) {
    return 'Flui can add servers here through the provider API, so a group may grow the cluster on its own; each node it adds is a server the provider bills.';
  }
  if (capability.hasCatalogue) {
    return 'Flui CANNOT add servers here. Do not offer to scale this cluster: the most a group can do is raise an alarm naming a shape and its price for a person to add. Warning is the whole contribution, and it is a real one.';
  }
  return 'Flui CANNOT add servers here and there is no catalogue — no shape and no price exist to name. Do not offer to scale, and do not name a server type: an alarm can only state what a machine has to hold (the `requirement`).';
}

/** `buy` or `warn`, so a model does not have to infer it from two booleans. */
function whatAnAgentCanDo(capability: CapabilityDto): 'buy' | 'warn' {
  return capability.canProvision ? 'buy' : 'warn';
}

/**
 * What a group authorises, and whether any of it reaches a provider.
 *
 * Two different statements, and a surface carrying only the first is a surface
 * that lies half the time. The bounds and the cap say what a group may reach;
 * `acts` says whether anything it decides gets that far, which a group set only
 * to decide does not. The second sentence is the API's and is carried word for
 * word rather than reworded here.
 */
function authorisedBy(group: GroupDto): string {
  const sentence = scalingConsequenceOf(group);
  const acts = group.acts;
  if (!acts) return sentence;
  return acts.acts
    ? `${sentence}. And it acts on that without asking again: ${acts.says}`
    : `${sentence} — and as things stand none of it reaches a provider: ${acts.says}`;
}

/** `acts` said as an instruction, so a model does not read the flag as the cap. */
function actuationNote(acts: ActuationDto | undefined): string {
  if (!acts) {
    return 'This installation did not say whether this group would reach a provider — it is running a build without that answer. Do not assume either way.';
  }
  if (!acts.acts) {
    return 'NOTHING this group decides reaches a provider. It decides, writes the decision down, and a person acts. Say that before offering to change anything here, and never report a configured group as one that will grow the cluster.';
  }
  return `Decisions by this group DO reach a provider, within the ceilings the group itself names: ${acts.says} Those ceilings are on the group and are read over the whole fleet, not per node.`;
}

/**
 * Whether the node a `replace` order would empty can be emptied.
 *
 * The quietest failure in the feature: a replacement whose drain is refused
 * waits for a machine it will never buy, for good, and nothing else tells that
 * apart from patience. Null is not a yes — it is three states that are all "no
 * answer", and reporting an order as ready on one of them invents the very fact
 * the check exists to establish.
 */
function drainNote(drainable: DrainCheckDto | null): string {
  if (!drainable) {
    return 'NOT ANSWERED: no pass has run, the last pass had nothing to drain, or the cluster could not be asked. This is not a yes — do not report this order as ready to proceed.';
  }
  if (drainable.ok) {
    return 'The node this order would empty can be emptied, as of the last pass.';
  }
  return 'HELD BACK: the node this order would empty CANNOT be emptied, so this order will never proceed and the group waits for a machine it will never add. Relay every blocker with its `what` and its `fix` — each one names something a person has to change.';
}

function standingOrderView(order: StandingOrderDto): Record<string, unknown> {
  const base = {
    kind: order.kind,
    shape: order.shape,
    region: order.region,
    wanted: order.wanted,
    replaces: order.replaces,
  };
  // An expansion drains nothing, so there is nothing to answer about it — and a
  // `drainable: null` beside an expansion would read as an unanswered check.
  return order.kind === 'replace'
    ? {
        ...base,
        drainable: order.drainable,
        drainableMeans: drainNote(order.drainable ?? null),
      }
    : base;
}

/**
 * What lower limits would give back, asked before they are saved. Null when
 * they remove nothing or the preview could not be read: the group checks again
 * before it removes anything, so a missing preview never blocks the write.
 */
async function removalOf(
  ctx: McpToolContext,
  groupId: string,
  bounds: { min?: number; desired?: number },
): Promise<RemovalDto | null> {
  try {
    const preview = await ctx.api.post<RemovalDto>(
      `/infrastructure/scaling-groups/${enc(groupId)}/removal-preview`,
      { min: bounds.min, desired: bounds.desired },
    );
    return preview.removes ? preview : null;
  } catch {
    return null;
  }
}

/**
 * The write, with the removal carried into whatever comes back: a write that
 * stops for a person's approval returns only a message, so the removal rides
 * on it — the person is asked about a machine, and the agent has to say which.
 */
async function withRemoval<T>(
  removal: RemovalDto | null,
  write: () => Promise<T>,
): Promise<T> {
  try {
    return await write();
  } catch (error) {
    if (removal && error instanceof Error) {
      error.message = `${error.message} If approved: ${removal.sentence}`;
    }
    throw error;
  }
}

function removalView(removal: RemovalDto): Record<string, unknown> {
  return {
    says: removal.sentence,
    node: removal.node,
    startsNow: removal.proceeds,
    moves: removal.moves,
    waitsFor: removal.waitsFor,
    relay:
      'Tell the person which machine goes and what runs on it, Flui’s own parts first, before or with the answer to the approval.',
  };
}

function groupView(group: GroupDto): Record<string, unknown> {
  return {
    groupId: group.id,
    name: group.name,
    cluster: `${group.clusterName} (${group.clusterId})`,
    provider: group.provider,
    currency: group.currency,
    capability: {
      ...group.capability,
      agentMay: whatAnAgentCanDo(group.capability),
      means: capabilityNote(group.capability),
    },
    bounds: {
      floorHeldNow: group.bounds.min,
      targetApproachedWhenTheMarketAllows: group.bounds.desired,
      ceilingUrgencyMayReachNow: group.bounds.max,
    },
    regionsInOrderOfPreference: group.regions,
    shapesInOrderOfPreference: group.shapes,
    strategy: group.strategy,
    settleSeconds: group.settleSeconds,
    memoryTriggerPercent: group.memoryTriggerPercent ?? null,
    limits: {
      hourlyBillingOnly: group.limits.hourlyBillingOnly,
      // Passed through as null on purpose: a zero here would read as "may spend
      // nothing", which is the opposite of what an absent cap means.
      monthlyCapEur: group.limits.maxMonthlyCost,
      monthlyCapIs:
        'The spending ceiling: a safety net under the node limits, required to add nodes automatically and always enforced by the engine.',
    },
    cost: costView(group.cost),
    provision: group.provision,
    acts: group.acts ?? null,
    actsMeans: actuationNote(group.acts),
    standingOrders: (group.standingOrders ?? []).map(standingOrderView),
    requirement: group.requirement,
    purchaseHeld: group.purchaseHeld ?? null,
    purchase: group.purchase ?? null,
    ...(group.purchaseHeld
      ? {
          purchaseHeldMeans: group.purchaseHeld.until
            ? 'The last node could not be added: it was sold out, or it never joined and is given back. The group tries again by itself at `until`; nobody has to do anything.'
            : 'A node failed to join and this group adds nothing more until someone asks it to try again with scaling_group_retry_purchase. Tell the user what failed first: retrying before the cause is fixed only fails again.',
        }
      : {}),
    authorises: authorisedBy(group),
  };
}

function rowView(row: RowDto): Record<string, unknown> {
  return {
    cluster: `${row.clusterName} (${row.clusterId})`,
    capability: {
      provider: row.capability.provider,
      agentMay: whatAnAgentCanDo(row.capability),
      means: capabilityNote(row.capability),
    },
    groupId: row.groupId,
    mode: row.mode?.label ?? null,
    // Named, not counted: a cluster's second group is exactly the one nobody
    // knows about, and a count leaves it unnamed until somebody asks again.
    groups: (row.groups ?? []).map((g) => ({
      groupId: g.id,
      name: g.name,
      provision: g.provision,
      ceilingUrgencyMayReachNow: g.bounds.max,
    })),
    bounds: row.bounds
      ? {
          floorHeldNow: row.bounds.min,
          targetApproachedWhenTheMarketAllows: row.bounds.desired,
          ceilingUrgencyMayReachNow: row.bounds.max,
        }
      : null,
    nodes: row.nodes,
    currency: row.currency,
    monthlyEur: row.monthlyEur,
    monthlyEurMeans: spendNote(row),
    unpricedNodes: row.unpricedNodes ?? 0,
    monthlyCapEur: row.monthlyCap,
    pendingPods: row.pendingPods,
    pendingPodsMeans: pendingNote(row),
    acts: row.acts ?? false,
    actsMeans: actsNote(row),
    openOrders: row.openOrders,
    blockedOrders: row.blockedOrders,
    blockedOrdersMeans:
      row.blockedOrders > 0
        ? `${row.blockedOrders} standing order(s) on this cluster wait for a node that cannot be emptied. They will never proceed on their own; read the group with scaling_group_get and relay each blocker.`
        : 'No standing order here is held back by a drain that cannot happen.',
    openAlarm: row.openAlarm,
    openAlarmMeans: alarmNote(row.openAlarm, row.currency),
    lastDecisionAt: row.lastDecisionAt,
    needsPerson: row.needsPerson,
  };
}

/**
 * Whether a node would actually arrive here, which is not what the provider
 * allows.
 *
 * A model that read `capability.canProvision` alone would tell somebody their
 * stuck pods are about to be answered by a machine that nothing is going to buy.
 */
function actsNote(row: RowDto): string {
  if (!row.capability.canProvision) {
    return 'Flui cannot create a server on this provider at all. Scaling here ends in an alarm addressed to a person, and that is the finished behaviour rather than a setting left off.';
  }
  if (row.acts) {
    return 'A group here is set to add nodes automatically, so a decision to add a node reaches the provider.';
  }
  return "Flui COULD create a server here and will not: every group on this cluster is set only to decide. Do not tell anyone a node is coming. Read the group with scaling_group_get — its `acts.says` says so in the installation's own words.";
}

/**
 * What the pending count is, and what its absence is.
 *
 * Null is a cluster no group could get an answer out of, which is the reading a
 * 0 would report as calm — during an outage, on exactly the row somebody is
 * looking at to find out whether there is one.
 */
function pendingNote(row: RowDto): string {
  if (row.pendingPods === null || row.pendingPods === undefined) {
    return 'NOT ANSWERED — no group of this cluster could find out what the scheduler was unable to place. This is not 0 and not calm: report it as unknown, and never as "nothing is waiting".';
  }
  return `${row.pendingPods} pod(s) the scheduler could not place, as the last pass saw them.`;
}

/**
 * What the monthly figure is, per row, in the four cases it can be in.
 *
 * Two of them show nothing for different reasons, and one shows a number that
 * is not the bill. A partially priced fleet reported as its floor is the one
 * mistake nobody checks, because the number looks like an answer.
 */
function spendNote(row: RowDto): string {
  if (row.capability.billing === 'none') {
    return 'There is no bill for this fleet and there never will be: these are the operator’s own machines, which Flui is never billed for. Permanently null — never report it as 0, and never as unknown pricing that might arrive later.';
  }
  if (row.monthlyEur === null) {
    return 'No node here carries a price yet, so there is no figure. That is not a fleet that costs nothing.';
  }
  if ((row.unpricedNodes ?? 0) > 0) {
    return `A FLOOR, not the bill: ${row.unpricedNodes} of ${row.nodes} nodes carry no price and add nothing to this figure. Say so whenever you quote it; the real bill is higher by an unknown amount.`;
  }
  return `The whole fleet is priced: this is what all ${row.nodes} node(s) commit to a month.`;
}

const NULL_PRICE_NOTE =
  '`monthlyEur` and `monthlyCapEur` count servers with their disk and public address, without VAT or traffic, in the row’s `currency`, which is not always euros; never add rows of different currencies. A `monthlyEur` of null is NOT zero: it means Flui has no bill to show for that fleet — the operator’s own machines (`capability.billing: "none"`, permanently), or nodes that carry no price yet. Never report it as free, and never add it up. Where `unpricedNodes` is above 0 the figure is a floor rather than the bill, and `monthlyEurMeans` says which case each row is in.';

const NO_GROUP_NOTE =
  'Rows with `groupId: null` are clusters nobody configured. They are listed on purpose: a cluster with no group will not grow and will raise no alarm when it should have, which is exactly the case a filtered list would hide.';

export const SCALING_TOOLS: ToolDef[] = [
  defineTool({
    name: 'scaling_group_get',
    routes: [
      'GET /infrastructure/scaling-groups/:id',
      'GET /infrastructure/clusters/:clusterId/scaling-groups',
    ],
    description:
      'Read a cluster’s scaling group — what it may add, how far it may grow, what it may spend and what the provider actually allows. Pass `groupId` for one group, or `clusterId` (or nothing, with a single cluster) for every group a cluster holds. Read the three bounds as three ROLES, not three numbers: `min` is a floor held right now; `desired` is a target approached only opportunistically and is deliberately NOT AWS’s desired capacity — being below it adds nothing on its own; `max` is how far urgency may reach right now. `settleSeconds` is not patience and never waits for a cheaper shape: it waits to be sure a pod is genuinely stuck rather than mid-schedule. `strategy` chooses only among shapes that ALREADY FIT — fitting is a precondition, never a strategy, so no strategy will ever pick a shape the pending pod cannot run on. The limits are in nodes: `cost` prices them with the provider list prices as scenarios from the minimum to the maximum — relay those, never multiply prices yourself. `monthlyCapEur` is the SPENDING CEILING, a safety net under the node limits that the engine checks before every node it adds; null is no ceiling at all, never a ceiling of zero — and an automatic group without one adds nothing on its own (`acts.acts` is false). Check `capability` before proposing anything: it is read from flags, never from the provider’s name. Then check `acts`, which answers the only question anybody has here — WOULD THIS GROUP DO ANYTHING — and is not the same as `capability`: the provider may allow adding a node that a group set only to decide will never add. `acts.says` is the API’s own sentence; relay it rather than rewording it. On a `replace` standing order, `drainable` says whether the node it would empty can be emptied: `ok: false` means that order will never proceed, and `null` is no answer at all rather than a yes.',
    scope: MCP_SCOPE.INFRA_READ,
    inputSchema: {
      groupId: z
        .string()
        .optional()
        .describe('One group. Omit to list the groups of a cluster.'),
      clusterId: CLUSTER_ID,
    },
    run: async (args, ctx) => {
      if (args.groupId) {
        const group = await ctx.api.get<GroupDto>(
          `/infrastructure/scaling-groups/${enc(args.groupId)}`,
        );
        return [group];
      }
      const clusterId = await resolveClusterId(ctx, args.clusterId);
      return ctx.api.get<GroupDto[]>(
        `/infrastructure/clusters/${enc(clusterId)}/scaling-groups`,
      );
    },
    forModel: (data) => {
      const groups = (Array.isArray(data) ? data : [data]) as GroupDto[];
      return {
        count: groups.length,
        groups: groups.map(groupView),
        ...(groups.length
          ? {}
          : {
              note: 'This cluster has no scaling group. It will not grow, and nothing will raise an alarm when it should have.',
            }),
      };
    },
  }),

  defineTool({
    name: 'scaling_overview',
    routes: [
      'GET /infrastructure/scaling',
      'GET /infrastructure/clusters/:clusterId/scaling',
    ],
    description:
      'One scaling row per cluster on this instance — INCLUDING the clusters that have no scaling group at all, and the clusters that can do nothing but raise an alarm. Those two are the cases somebody is needed for, so they are never filtered out; `needsPerson` is the one line that says which. Pass `clusterId` for a single cluster, or nothing for all of them. Every row NAMES the groups its cluster holds, so a second group is never invisible and no follow-up read is needed to find one. `monthlyEur: null` means Flui has no bill to show, not that the fleet is free — and where `unpricedNodes` is above 0 the figure is a FLOOR and not the bill, so quote it as one. `nodes` above `max` on a cluster Flui cannot provision was not refused by anything — the machines were attached by hand and the ceiling can only report it. `pendingPods: null` is NOT 0: no group of that cluster could find out what the scheduler was unable to place, so report it as unknown rather than as calm — a cluster mid-outage answers nothing and would otherwise read as the quietest row on the list. `blockedOrders` counts standing orders waiting on a node that cannot be emptied; each one is a node that will never be added, and nothing else distinguishes it from patience.',
    scope: MCP_SCOPE.INFRA_READ,
    inputSchema: { clusterId: CLUSTER_ID },
    run: (args, ctx) =>
      args.clusterId
        ? ctx.api.get<RowDto>(
            `/infrastructure/clusters/${enc(args.clusterId)}/scaling`,
          )
        : ctx.api.get<RowDto[]>('/infrastructure/scaling'),
    forModel: (data) => {
      const rows = (Array.isArray(data) ? data : [data]) as RowDto[];
      return {
        count: rows.length,
        clustersWithoutAGroup: rows.filter((r) => !r.groupId).length,
        clustersThatCanOnlyWarn: rows.filter((r) => !r.capability.canProvision)
          .length,
        needAPerson: rows.filter((r) => r.needsPerson).length,
        rows: rows.map(rowView),
        notes: [NULL_PRICE_NOTE, NO_GROUP_NOTE],
      };
    },
  }),

  defineTool({
    name: 'scaling_why',
    routes: [
      'GET /infrastructure/clusters/:clusterId/scaling-decisions',
      'GET /infrastructure/scaling-groups/:id/decisions',
      'GET /infrastructure/clusters/:clusterId/scaling-groups',
    ],
    description:
      'What was decided on a cluster, and — the half that matters — what was DECLINED, newest first. Ask it of the CLUSTER: pass `clusterId` (or nothing, with a single cluster) and every group answers, each decision naming the group that took it. Pass `groupId` only to narrow it to one group. Never pick a group in order to ask why nothing happened — on a cluster with two groups that answers about the wrong fleet. Read this before ever proposing to scale anything: if the recent decisions are declines, nothing was scaled for the reason each `why` gives, and proposing the same thing again produces the same decline. Declines and alarms are first-class decisions here, not noise: `outcome: "declined"` carries the whole answer in `why`, and `outcome: "alerted"` carries `asks` — the sentence addressed to a person, which nothing in Flui will clear on its own. `considered` lists the candidates walked past with the reason each lost, and two of those reasons must not be collapsed: `over-budget` means the shape cost too much, `refused-by-limit` means it was available and affordable and this group’s own rules excluded it anyway. `outcome: "added"` and `outcome: "removed"` are decisions that reached a provider — a node was added, or a node was drained and removed — and their `why` names the gate that let it through. Relay `why` in full on every outcome: where adding a node was refused it says WHICH gate refused it, in words — the group is set to decide and not act, a machine is already on its way, the cluster is not ready, the shape carries no price against a ceiling the group named, the region is outside the cluster’s network — and those are different situations with different fixes. Never flatten one of them to "scaling did not work". An empty list means the group has decided nothing yet, NOT that it looked and found nothing to do.',
    scope: MCP_SCOPE.INFRA_READ,
    inputSchema: {
      groupId: z
        .string()
        .optional()
        .describe(
          'Narrow the answer to one group. Omit to hear from every group on the cluster.',
        ),
      clusterId: CLUSTER_ID,
      limit: coerceNumber(z.number().int().min(1).max(200))
        .optional()
        .describe('How many decisions to read back. Default 50.'),
      outcome: z
        .string()
        .optional()
        .describe(
          'Comma list to keep only these: added, replaced, removed, declined, alerted, changed, node-ordered, node-joined, purchase-failed, node-drained, node-removed; or `nodes` for every row where a machine came or went.',
        ),
      force: z
        .string()
        .optional()
        .describe(
          'Comma list: urgency, opportunity, person (a person changing the group), fleet (what happened to a machine after it was ordered).',
        ),
      since: z
        .string()
        .optional()
        .describe('ISO time; older rows are left out.'),
      until: z
        .string()
        .optional()
        .describe('ISO time; newer rows are left out.'),
      before: z
        .string()
        .optional()
        .describe(
          'The `at` of the last row you read: returns the next, older page.',
        ),
    },
    run: async (args, ctx) => {
      const query = Object.fromEntries(
        Object.entries({
          limit: args.limit,
          outcome: args.outcome,
          force: args.force,
          since: args.since,
          until: args.until,
          before: args.before,
          collapse: 'true',
        }).filter(([, v]) => v !== undefined),
      );
      const limit = Object.keys(query).length ? query : undefined;
      if (args.groupId) {
        const decisions = await ctx.api.get<DecisionDto[]>(
          `/infrastructure/scaling-groups/${enc(args.groupId)}/decisions`,
          limit,
        );
        return { asked: 'group', groupId: args.groupId, decisions };
      }

      const clusterId = await resolveClusterId(ctx, args.clusterId);
      const decisions = await ctx.api.get<ClusterDecisionDto[]>(
        `/infrastructure/clusters/${enc(clusterId)}/scaling-decisions`,
        limit,
      );
      // Bought only where it is needed: an empty list is two different answers
      // — no group exists, or none has been evaluated — and the second read is
      // the only thing that tells them apart.
      const groups = decisions.length
        ? []
        : await ctx.api.get<GroupDto[]>(
            `/infrastructure/clusters/${enc(clusterId)}/scaling-groups`,
          );
      return { asked: 'cluster', clusterId, decisions, groups };
    },
    forModel: (data) => {
      const d = data as {
        asked: 'group' | 'cluster';
        groupId?: string;
        clusterId?: string;
        decisions: ClusterDecisionDto[];
        groups?: GroupDto[];
      };
      const rows = d.decisions ?? [];
      const counted = (outcome: string) =>
        rows.filter((r) => r.outcome === outcome).length;
      return {
        askedOf: d.asked,
        ...(d.groupId ? { groupId: d.groupId } : {}),
        ...(d.clusterId ? { clusterId: d.clusterId } : {}),
        // Counted before the list, and the declines first: they are the answer
        // to the only question anybody asks an autoscaler.
        declined: counted('declined'),
        alerted: counted('alerted'),
        acted: counted('added') + counted('replaced') + counted('removed'),
        // Broken out beside the total, because "something happened to a machine"
        // and "a machine was bought" are not the same news to relay: `removed`
        // is a node that went back, and `added` is money that was committed.
        added: counted('added'),
        replaced: counted('replaced'),
        removed: counted('removed'),
        openAsks: rows.filter((r) => r.outcome === 'alerted' && r.asks).length,
        decisions: rows.map((r) => ({
          ...(r.groupName ? { group: `${r.groupName} (${r.groupId})` } : {}),
          at: r.at,
          force: r.force,
          outcome: r.outcome,
          saw: r.saw,
          did: r.did,
          why: r.why,
          asks: r.asks,
          shape: r.shape,
          region: r.region,
          hourlyEur: r.hourlyEur,
          considered: r.considered ?? [],
          operation: r.operation ?? null,
        })),
        note: silenceNote(rows, d.asked, d.groups),
      };
    },
  }),

  defineTool({
    name: 'scaling_group_set',
    routes: [
      'POST /infrastructure/clusters/:clusterId/scaling-groups',
      'PATCH /infrastructure/scaling-groups/:id',
    ],
    description:
      'Write or change a cluster’s scaling group — the standing authority for how large it may grow and how much it may spend unattended. Pass `groupId` to change an existing group, or `clusterId` (or nothing, with a single cluster) plus `name` and `bounds` to write a new one. THIS ASKS A PERSON: the route is inside Flui’s action cycle, so the call comes back as a request carrying the figure it derived from your own bounds and limits — "up to 5 nodes, never past a spending ceiling of €40 a month, without asking you" — and you must stop and tell the user exactly what was asked for; once they allow it Flui does it by itself, so read the outcome with `request_get` instead of calling again. `bounds` is replaced whole and so is `limits`: sending `limits` without `maxMonthlyCost` REMOVES the monthly ceiling, it does not leave it alone, so restate the cap every time. `provision: "automatic"` is refused wherever `capability.canProvision` is false — read scaling_group_get first and do not retry it there — and refused without `limits.maxMonthlyCost` above 0. Reason with the person in NODES (min/max); the money follows — read scaling_cost for the scenarios first. The spending ceiling is a safety net under the node limits, not the main choice: offer the group’s `cost.suggestedCeilingEur` (it covers the worst case) and let the person confirm or change it, never invent one. Where there is no catalogue, `shapes` and `regions` are refused and `requirement` (what a machine must hold) is required instead; where there is one, the reverse. A standing order may only name a shape and a region the group is already allowed to add, or it is a wait that can never end; `region: "any"` waits for the first of the group’s regions that has the shape, its own first. An `expand` order adds nodes only while the fleet is below `bounds.desired`, whatever the load: to "add one cx33 in fsn1 as soon as it can be had", raise `desired` by one in the same call and add the order; it closes itself once the fleet reaches the target. Every bound counts the whole fleet, master included, so all three sit between 1 and 20. `provision: "automatic"` is what makes a group act without asking again, and `bounds.max` with the spending ceiling `maxMonthlyCost` underneath are the limits it acts within — all three on the group, where a reader can see them. The answer carries `acts` and `acts.says`; relay that sentence rather than rewording it, and never state a monthly figure that is not the one the group itself carries.',
    scope: MCP_SCOPE.INFRA_WRITE,
    inputSchema: {
      groupId: z
        .string()
        .optional()
        .describe('Change this group. Omit to write a new one.'),
      clusterId: CLUSTER_ID,
      name: z
        .string()
        .optional()
        .describe('Required when writing a new group; unique per cluster.'),
      bounds: z
        .strictObject({
          min: z
            .number()
            .int()
            .min(MIN_FLEET_NODES)
            .max(MAX_FLEET_NODES)
            .describe('The floor, held right now and always.'),
          desired: z
            .number()
            .int()
            .min(MIN_FLEET_NODES)
            .max(MAX_FLEET_NODES)
            .describe(
              'The target, approached only when the market allows. Not AWS’s desired capacity: being below it adds nothing by itself.',
            ),
          max: z
            .number()
            .int()
            .min(MIN_FLEET_NODES)
            .max(MAX_FLEET_NODES)
            .describe(
              'How far urgency may reach right now, counting the whole fleet including the master. Between 1 and 20: a cluster always holds its master, so a ceiling below one fences nothing.',
            ),
        })
        .optional()
        .describe(
          'All three together, replaced whole: min <= desired <= max or the write is refused.',
        ),
      regions: z
        .array(z.string())
        .optional()
        .describe(
          'Where it may add nodes. Refused where there is no catalogue.',
        ),
      shapes: z
        .array(z.string())
        .optional()
        .describe(
          'What it may add, in order of preference — the order IS the preference. An arm shape is accepted: "Arm server: apps deployed from a repository are built for x86 and will not run on it. Catalog apps run normally." A fleet never mixes architectures. Refused where there is no catalogue.',
        ),
      strategy: z
        .enum(PLACEMENT_STRATEGIES)
        .optional()
        .describe(
          'How to choose among the shapes that already fit. Fitting is a precondition, not one of these. "spread" adds each node in the allowed region holding the fewest nodes and removes from the region holding the most: with regions fsn1,nbg1,hel1 and min 3, one node in each.',
        ),
      settleSeconds: coerceNumber(z.number().int().min(0).max(3600))
        .optional()
        .describe(
          'How long a pod must have been stuck before this adds a node. Never a wait for a cheaper shape.',
        ),
      memoryTriggerPercent: coerceNumber(z.number().int().min(50).max(95))
        .nullable()
        .optional()
        .describe(
          'Percent of memory really in use, on every machine that takes work, at which this adds a node even with nothing waiting. A node added this way past the target holds no app data and goes back once the memory fits without it. When only one machine is full, apps that keep nothing on it start again on another. null turns it off, which is the default: then only an app with nowhere to run adds a node.',
        ),
      limits: z
        .strictObject({
          hourlyBillingOnly: coerceBoolean().optional(),
          maxMonthlyCost: z
            .number()
            .min(0)
            .nullable()
            .optional()
            .describe(
              'The spending ceiling a month, in the group’s `currency`: the safety net under the node limits. Leaving it out removes it; it does not set it to zero. Required, above 0, when provision is automatic.',
            ),
        })
        .optional()
        .describe('Replaced whole. Restate every field you want kept.'),
      provision: z
        .enum(['automatic', 'manual'])
        .optional()
        .describe(
          'Refused as "automatic" wherever the provider has no API to create servers.',
        ),
      standingOrders: z
        .array(
          z.strictObject({
            kind: z.enum(['expand', 'replace']),
            shape: z.string(),
            region: z.string(),
            wanted: z.number().int().min(1),
            replaces: z
              .string()
              .nullable()
              .optional()
              .describe(
                'The node to drain and remove. Required for "replace", refused for "expand".',
              ),
          }),
        )
        .optional()
        .describe('What the group would rather be running, when it can be.'),
      requirement: z
        .strictObject({ cpu: z.string(), memory: z.string() })
        .nullable()
        .optional()
        .describe(
          'What a machine has to hold, where no catalogue names shapes. Refused where one does.',
        ),
    },
    run: async (args, ctx) => {
      const { groupId, clusterId, ...rest } = args;
      const body = Object.fromEntries(
        Object.entries(rest).filter(([, value]) => value !== undefined),
      );

      if (groupId) {
        const removal = args.bounds
          ? await removalOf(ctx, groupId, args.bounds)
          : null;
        const group = await withRemoval(removal, () =>
          ctx.api.patch<GroupDto>(
            `/infrastructure/scaling-groups/${enc(groupId)}`,
            body,
          ),
        );
        return { ...written(group, 'changed'), removal };
      }

      if (!args.name || !args.bounds) {
        throw new Error(
          'Writing a new scaling group needs `name` and `bounds` (min, desired, max). Pass `groupId` instead to change one that already exists.',
        );
      }
      const target = await resolveClusterId(ctx, clusterId);
      const group = await ctx.api.post<GroupDto>(
        `/infrastructure/clusters/${enc(target)}/scaling-groups`,
        body,
      );
      return written(group, 'written');
    },
    forModel: (data) => {
      const d = data as {
        outcome: string;
        group: GroupDto;
        note: string;
        removal?: RemovalDto | null;
      };
      return {
        outcome: d.outcome,
        authorises: authorisedBy(d.group),
        acts: d.group.acts ?? null,
        actsMeans: actuationNote(d.group.acts),
        group: groupView(d.group),
        ...(d.removal ? { removal: removalView(d.removal) } : {}),
        note: d.note,
      };
    },
  }),

  defineTool({
    name: 'scaling_cost',
    routes: ['POST /infrastructure/clusters/:clusterId/scaling/cost'],
    description:
      'What node limits would cost on a cluster, before anything is written: scenarios from always at the minimum to the maximum all month, priced with the provider list prices, and where a spending ceiling would stop the fleet. Pass `min` and `max` in nodes (master included, 1 to 20) and optionally `shapes`, `regions` and `maxMonthlyCost`; what you leave out is read from the cluster’s first group. Use it before proposing bounds or a ceiling with scaling_group_set, and relay the figures as they come back. Spends nothing and changes nothing.',
    scope: MCP_SCOPE.INFRA_READ,
    inputSchema: {
      clusterId: CLUSTER_ID,
      min: coerceNumber(
        z.number().int().min(MIN_FLEET_NODES).max(MAX_FLEET_NODES),
      )
        .optional()
        .describe('The fewest nodes, master included.'),
      max: coerceNumber(
        z.number().int().min(MIN_FLEET_NODES).max(MAX_FLEET_NODES),
      )
        .optional()
        .describe('The most nodes, master included.'),
      shapes: z
        .array(z.string())
        .optional()
        .describe('The machines the group may add.'),
      regions: z
        .array(z.string())
        .optional()
        .describe('Where it may add nodes.'),
      maxMonthlyCost: z
        .number()
        .min(0)
        .nullable()
        .optional()
        .describe('A spending ceiling to weigh against the scenarios.'),
    },
    run: async (args, ctx) => {
      const clusterId = await resolveClusterId(ctx, args.clusterId);
      const body: Record<string, unknown> = {};
      if (args.min !== undefined || args.max !== undefined) {
        if (args.min === undefined || args.max === undefined) {
          throw new Error('Pass both `min` and `max`, or neither.');
        }
        body.bounds = { min: args.min, max: args.max };
      }
      if (args.shapes !== undefined) body.shapes = args.shapes;
      if (args.regions !== undefined) body.regions = args.regions;
      if (args.maxMonthlyCost !== undefined) {
        body.maxMonthlyCost = args.maxMonthlyCost;
      }
      return ctx.api.post<CostDto>(
        `/infrastructure/clusters/${enc(clusterId)}/scaling/cost`,
        body,
      );
    },
    forModel: (data) =>
      costView(data as CostDto) ?? {
        priced: false,
        means: 'No cost reading came back.',
      },
  }),

  defineTool({
    name: 'scaling_preview',
    routes: [
      'GET /infrastructure/scaling-groups/:id/preview',
      'GET /infrastructure/clusters/:clusterId/scaling-groups',
    ],
    description:
      'What a scaling group would do if a node were needed right now, and how much room is left before one is. Adds nothing. `room.nodes` gives each node what apps RESERVE against what it can hold — reservations, not usage: a node idle on every graph can still be full for the next app, and reservations are what make Flui add a node. Beside them, `used` is what the node uses now (null when unreadable) and `limits` what its apps may grow to; limits above `allocatable` memory means a spike can make the node stop apps before a new one arrives. `room.largestFit` is the largest app that still fits without adding a node: anything bigger waits, and the group adds one only if its mode (`acts.label` of the group, e.g. "Manual — Flui does not add nodes") says it does — otherwise it names the machine in an alarm. `ladder` is every rung the engine would walk, each with why it loses; `chosen` the one that would win; `asks` the alarm sentence when no node can be added, and `blocked` its headline with the ways out, each computed (`raise-cap` with the smallest spending ceiling that is enough, `raise-max-nodes`, `add-shape` naming a machine that fits the app and runs on the cluster’s architecture, `attach`) — offer those, never invent others; changing a group is scaling_group_set. Use this to answer "are we close to scaling?" — relay largestFit in plain words.',
    scope: MCP_SCOPE.INFRA_READ,
    inputSchema: {
      groupId: z
        .string()
        .optional()
        .describe('The group. Omit on a cluster with a single group.'),
      clusterId: CLUSTER_ID,
    },
    run: async (args, ctx) => {
      let groupId = args.groupId;
      if (!groupId) {
        const clusterId = await resolveClusterId(ctx, args.clusterId);
        const groups = await ctx.api.get<GroupDto[]>(
          `/infrastructure/clusters/${enc(clusterId)}/scaling-groups`,
        );
        if (groups.length !== 1) {
          throw new Error(
            groups.length
              ? 'This cluster has several scaling groups: pass groupId.'
              : 'This cluster has no scaling group, so no node would be added for it.',
          );
        }
        groupId = groups[0].id;
      }
      return ctx.api.get(
        `/infrastructure/scaling-groups/${enc(groupId)}/preview`,
      );
    },
  }),

  defineTool({
    name: 'scaling_approve_purchase',
    routes: ['POST /infrastructure/scaling-groups/:id/approve-purchase'],
    description:
      'Add, once, the node a MANUAL scaling group proposes (scaling_preview `chosen`). Only when the person asked for this node in this conversation — never on your own initiative: it spends money, the new node is a server the provider bills. Pass the shape and region the person saw; if the proposal has changed, nothing is added and the refusal says what it is now. Every limit still holds (nodes, money, a node on its way). The group stays manual. Follow the new node with operation_status.',
    scope: MCP_SCOPE.INFRA_WRITE,
    inputSchema: {
      groupId: z.string(),
      shape: z.string(),
      region: z.string(),
    },
    run: (args, ctx) =>
      ctx.api.post(
        `/infrastructure/scaling-groups/${enc(args.groupId)}/approve-purchase`,
        { shape: args.shape, region: args.region },
      ),
  }),

  defineTool({
    name: 'scaling_group_floor',
    routes: ['PATCH /infrastructure/scaling-groups/:id/floor'],
    description:
      'Add or remove a node — the only way a cluster changes its nodes: move its scaling group’s floor (`min`, master included). One more: min + 1. One fewer: min − 1. The target moves with it. THIS ASKS A PERSON (action cycle). Then read `acts`: a manual group only proposes — show scaling_preview `chosen` (to add, with its price) or `giveBack` (the node to remove) and, only if the person asks, call scaling_approve_purchase or scaling_approve_removal; an automatic group acts within its ceilings on its own. BYOS machines are attached with `flui node connect` instead.',
    scope: MCP_SCOPE.INFRA_WRITE,
    inputSchema: {
      groupId: z.string(),
      min: coerceNumber(z.number().int().min(1).max(20)),
    },
    run: async (args, ctx) => {
      const removal = await removalOf(ctx, args.groupId, {
        min: args.min,
        desired: args.min,
      });
      const group = await withRemoval(removal, () =>
        ctx.api.patch<GroupDto>(
          `/infrastructure/scaling-groups/${enc(args.groupId)}/floor`,
          { min: args.min },
        ),
      );
      return removal?.removes ? { ...group, removal } : group;
    },
    forModel: (data) => {
      const d = data as GroupDto & { removal?: RemovalDto | null };
      return d.removal
        ? { ...groupView(d), removal: removalView(d.removal) }
        : groupView(d);
    },
  }),

  defineTool({
    name: 'scaling_approve_removal',
    routes: ['POST /infrastructure/scaling-groups/:id/approve-removal'],
    description:
      'Remove, once, the node a MANUAL scaling group names (scaling_preview `giveBack`), after its minimum was lowered. Only when the person asked for it in this conversation: the node is drained and deleted, and what was on it moves to the nodes that stay. Pass the node the person saw; if the group names another now, nothing is removed and the refusal says which. The group stays manual. Follow it with operation_status.',
    scope: MCP_SCOPE.INFRA_DESTRUCTIVE,
    inputSchema: {
      groupId: z.string(),
      node: z
        .string()
        .describe('Node name or ID from scaling_preview `giveBack`.'),
    },
    run: (args, ctx) =>
      ctx.api.post(
        `/infrastructure/scaling-groups/${enc(args.groupId)}/approve-removal`,
        { node: args.node },
      ),
  }),

  defineTool({
    name: 'scaling_group_retry_purchase',
    routes: ['POST /infrastructure/scaling-groups/:id/retry-purchase'],
    description:
      'Let a scaling group add nodes again after a node failed to join. A failed addition holds the group back — shown as `purchaseHeld` by scaling_group_get — so a failing one is not retried every minute, possibly leaving a server behind each time. Call this only once the user says the cause is fixed. It adds nothing by itself: the next pass may add a node, inside the same bounds and ceiling.',
    scope: MCP_SCOPE.INFRA_WRITE,
    inputSchema: { groupId: z.string() },
    run: (args, ctx) =>
      ctx.api.post<GroupDto>(
        `/infrastructure/scaling-groups/${enc(args.groupId)}/retry-purchase`,
      ),
    forModel: (data) => groupView(data as GroupDto),
  }),
];

function written(
  group: GroupDto,
  outcome: 'written' | 'changed',
): { outcome: string; group: GroupDto; note: string } {
  return {
    outcome,
    group,
    // What a person just agreed to, said back in the same words the request
    // asked it in — and, where nothing can be bought, said as the alarm it
    // really is rather than as a purchase that will never happen.
    note: `Tell the user what this now authorises: ${authorisedBy(group)}. ${actuationNote(group.acts)}`,
  };
}

/**
 * What an empty answer means, which is never "everything is fine".
 *
 * A cluster with no group at all will not grow and will raise no alarm when it
 * should have; a cluster whose groups exist but have decided nothing has simply
 * not been evaluated. Reported as the same thing, the first one disappears.
 */
function silenceNote(
  rows: DecisionDto[],
  asked: 'group' | 'cluster',
  groups?: GroupDto[],
): string {
  if (rows.length) {
    return 'A decline is an answer, not a gap. Relay the `why` of the most recent decision rather than proposing the action it already refused, and relay `asks` verbatim on an alarm — nothing here clears one. On `added` and `removed` a machine actually changed and `why` names the gate that let it through; on a decline the same field names the gate that stopped it. Relay `why` in full either way, and never summarise it as "nothing happened". A decision that added or removed a machine carries `operation`: the decision is written when the new node is ordered, and `operation.state` says what became of it since — `running` with its `step`, `completed`, or `failed` with its `error`. Report that state, never the decision alone, and follow a running one with operation_status.';
  }
  if (asked === 'cluster' && groups && !groups.length) {
    return 'This cluster has no scaling group, so nothing has been decided for it. It will not grow and it will raise no alarm — say that, rather than reporting that no scaling was needed.';
  }
  const subject =
    asked === 'cluster' ? 'any group on this cluster' : 'this group';
  return `Nothing has been decided for ${subject} yet. That means no reconciliation has run against it, NOT that it looked and found nothing to do — do not report it as "everything is fine".`;
}
