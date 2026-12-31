import { currencyOf } from '../../clusters/costs/provider-billing';
import { Injectable, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Not, Repository } from 'typeorm';
import * as k8s from '@kubernetes/client-node';
import { ClusterEntity } from '../../clusters/entities/cluster.entity';
import {
  ClusterNodeEntity,
  NodeStatus,
  NodeType,
} from '../../clusters/entities/cluster-node.entity';
import {
  UnschedulablePods,
  UnschedulablePodsService,
} from '../../clusters/services/unschedulable-pods.service';
import { AvailabilityCatalogueService } from '../catalogue/availability-catalogue.service';
import { unreadCatalogue } from '../catalogue/catalogue.core';
import { ScalingGroupEntity } from '../entities/scaling-group.entity';
import { ProviderScalingCapability } from '../scaling-capability';
import {
  ConsideredCandidate,
  DecisionOutcome,
  ScalingForce,
  ScalingIntent,
  StandingOrderConfig,
  buysOnItsOwn,
} from '../scaling.core';
import { ScalingGroupService } from '../services/scaling-group.service';
import { ScalingPreviewDto } from '../dto/scaling-preview.dto';
import {
  FleetFacts,
  LadderInput,
  LadderResult,
  LadderRung,
  PendingDemand,
  ShapeFactsReading,
  budgetFloorNote,
  evaluateStandingOrder,
  everyCandidate,
  fleetOf,
  monthlyFrom,
  pricePhrase,
  alarmBlock,
  reasonsOf,
  walkLadder,
} from './engine.core';
import { ShapeFactsService } from './shape-facts.service';
import { DrainCheck, drainSummary } from './drain.core';
import { firstToEmpty, removableInOrder } from './removable.core';
import { giveBackReasons, giveBackSentence } from './give-back.core';
import { fitSummary } from './fit.core';
import { DrainFeasibilityService } from './drain-feasibility.service';
import {
  MemoryOfFleet,
  MemoryPressureService,
} from './memory-pressure.service';
import {
  MovableApp,
  RETURN_GAP_POINTS,
  percentUsed,
} from './memory-pressure.core';
import { NodeReserveService } from './node-reserve.service';
import { fleetArchitecture } from './reserve.core';
import { withTimeout } from '../../shared/utils/with-timeout.util';
import {
  WhatIfAnswer,
  WhatIfAsk,
  WhatIfGroup,
  answerWhatIf,
} from './what-if.core';

/**
 * How long a preview waits for the room on each node. It is read beside the
 * assessment rather than after it, and a cluster that has not answered by then
 * shows as not asked instead of holding the page.
 */
const PREVIEW_ROOM_DEADLINE_MS = 8_000;

/** What one pass over one group concluded, and would have written down. */
export interface ScalingAssessment {
  groupId: string;
  clusterId: string;
  force: ScalingForce;
  outcome: DecisionOutcome;
  saw: string;
  did: string;
  why: string;
  asks: string | null;
  shape: string | null;
  region: string | null;
  hourlyEur: number | null;
  considered: ConsideredCandidate[];
  /**
   * What this decision would do to the fleet, where it would do anything.
   *
   * Null on every decision that ends in words, which is all of them here:
   * nothing in this service can create, resize or remove a machine, and the
   * intent is what something else needs in order to.
   */
  intent: ScalingIntent | null;
  /** Whether the node a replacement would empty can actually be emptied. */
  drain: DrainCheck | null;
  /** Pods the scheduler could not place. Null is an unanswered cluster, never 0. */
  pendingPods: number | null;
  preview: ScalingPreviewDto;
  /**
   * Expansion orders the fleet has already fulfilled: it stands at the target
   * they were written to reach. Read here and removed by the loop that acts,
   * so a preview never changes a group.
   */
  fulfilledExpansions: boolean;
  /** Nodes named by replace orders that are no longer in the fleet: those orders are done. */
  fulfilledReplacements: string[];
  /** Apps to start again off a machine short of memory, where one has room. */
  relief?: { fullest: string; apps: MovableApp[] };
  /** No machine is short of memory any more. */
  memorySettled?: boolean;
}

/** Everything a decision carries but the identity of what it was decided about. */
type DecisionDraft = Omit<
  ScalingAssessment,
  | 'groupId'
  | 'clusterId'
  | 'preview'
  | 'pendingPods'
  | 'fulfilledExpansions'
  | 'fulfilledReplacements'
>;

/**
 * The two forces on one fleet, decided and never acted on.
 *
 * Urgency runs on seconds and never waits: a pod cannot be placed, so a ladder
 * of fallbacks is walked and the first rung that would work wins. Opportunity
 * runs on hours and waiting *is* the mechanism: it grows toward the target when
 * the market allows, and nobody is held up if it never fires.
 *
 * They meet in one rule: urgency always wins, and the patient side stands down
 * entirely while anything is waiting — including while the cluster cannot be
 * asked whether anything is, because silence does not rule a pending pod out.
 *
 * Nothing here creates, resizes or removes a machine. Every outcome is a row
 * somebody can read, and the rows that decided nothing are the ones that answer
 * the only question an autoscaler is ever asked.
 */
@Injectable()
export class ScalingEngineService {
  constructor(
    @InjectRepository(ClusterNodeEntity)
    private readonly nodes: Repository<ClusterNodeEntity>,
    private readonly groups: ScalingGroupService,
    private readonly pending: UnschedulablePodsService,
    private readonly catalogue: AvailabilityCatalogueService,
    private readonly shapes: ShapeFactsService,
    private readonly drain: DrainFeasibilityService,
    @Optional() private readonly reserves?: NodeReserveService,
    @Optional() private readonly memory?: MemoryPressureService,
  ) {}

  async preview(groupId: string): Promise<ScalingPreviewDto> {
    const { group, cluster } = await this.groups.withCluster(groupId);
    // Asked here and not on every pass: the loop decides on what is waiting,
    // and room is for a person reading how close the next purchase is.
    const room = withTimeout(
      this.drain.fleetRoom(cluster),
      PREVIEW_ROOM_DEADLINE_MS,
    );
    const assessment = await this.assess(group, cluster);
    const preview = assessment.preview;
    // The ladder counts the node on its way into the spend and finds no room
    // for a second one, which nobody needs: the waiting work lands on the first.
    const blocked =
      preview.blocked && (await this.groups.nodeOnItsWay(cluster.id))
        ? null
        : preview.blocked;
    return {
      ...preview,
      blocked,
      giveBack: await this.giveBackOf(group, cluster, assessment),
      room: await room,
    };
  }

  private async giveBackOf(
    group: ScalingGroupEntity,
    cluster: ClusterEntity,
    assessment: ScalingAssessment,
  ): Promise<ScalingPreviewDto['giveBack']> {
    const intent = assessment.intent;
    if (intent?.kind !== 'remove' || !intent.node) return null;
    const node = await this.nodes.findOne({ where: { id: intent.node } });
    return {
      nodeId: intent.node,
      node: node?.serverName ?? intent.node,
      onItsOwn:
        this.groups.capabilityOf(cluster.provider).canProvision &&
        buysOnItsOwn(group),
    };
  }

  async whatIf(
    clusterId: string,
    ask: WhatIfAsk,
    releasing?: (pod: k8s.V1Pod) => boolean,
  ): Promise<WhatIfAnswer> {
    const { cluster, groups } = await this.groups.ofCluster(clusterId);
    const room = await this.drain.fleetRoom(cluster, releasing);
    const rows = await this.fleetRows(cluster);
    const fleet = fleetOf(rows, {
      nodes: cluster.nodeCount ?? 0,
      shape: cluster.nodeSize ?? null,
    });
    const demand: PendingDemand = {
      name: 'this app',
      cpuMillicores: ask.cpuMillicores,
      memoryMi: ask.memoryMi,
    };
    const capability = this.groups.capabilityOf(cluster.provider);
    const judged: WhatIfGroup[] = [];
    for (const group of groups) {
      const input = await this.ladderInput(
        group,
        cluster,
        capability,
        fleet,
        demand,
        group.maxNodes,
        rows,
      );
      judged.push({
        id: group.id,
        provision: group.provision,
        input,
        ladder: walkLadder(input),
      });
    }
    return {
      ...answerWhatIf(ask, room, judged),
      currency: currencyOf(cluster.provider),
    };
  }

  async assess(
    group: ScalingGroupEntity,
    cluster: ClusterEntity,
    { observe = false }: { observe?: boolean } = {},
  ): Promise<ScalingAssessment> {
    const capability = this.groups.capabilityOf(cluster.provider);
    const waiting = await this.pending.read(cluster);
    const recorded = await this.fleetRows(cluster);
    const lost = await this.neverArrived(cluster, recorded);
    const rows = recorded.filter((row) => !neverJoined(row));
    const fleet = fleetOf(rows, {
      nodes: cluster.nodeCount ?? 0,
      shape: cluster.nodeSize ?? null,
    });
    const input = await this.ladderInput(
      group,
      cluster,
      capability,
      fleet,
      demandOf(waiting),
      group.maxNodes,
      rows,
    );

    const urgency = walkLadder(input);
    const held = heldBecause(waiting);
    const preview = toPreview(group.id, waiting, held, urgency, input);

    const decision =
      lost && capability.canProvision
        ? giveBackNeverJoined(lost, input)
        : await this.decide(
            input,
            group,
            cluster,
            rows,
            waiting,
            urgency,
            observe,
          );
    return {
      ...decision,
      groupId: group.id,
      clusterId: cluster.id,
      pendingPods: waiting ? waiting.count : null,
      preview,
      fulfilledExpansions:
        fleet.nodes >= group.desiredNodes &&
        (group.standingOrders ?? []).some((order) => order.kind === 'expand'),
      fulfilledReplacements: (group.standingOrders ?? [])
        .filter((order) => order.kind === 'replace' && order.replaces)
        .map((order) => order.replaces as string)
        .filter((name) => !rows.some((row) => row.serverName === name)),
    };
  }

  private async decide(
    input: LadderInput,
    group: ScalingGroupEntity,
    cluster: ClusterEntity,
    rows: ClusterNodeEntity[],
    waiting: UnschedulablePods | null,
    urgency: LadderResult,
    observe: boolean,
  ): Promise<DecisionDraft> {
    if (!waiting) {
      // The floor is not a reading of the cluster: it is a fact about the
      // fleet's own rows, and it is the one bound held now, always. Standing it
      // down because a pod read failed leaves an installation below its floor
      // exactly when its cluster is in trouble — which is the moment the floor
      // exists for.
      if (input.fleet.nodes < group.minNodes) {
        return this.fromLadder(
          input,
          urgency,
          'urgency',
          `The cluster could not be asked what is waiting, and the fleet is at ${input.fleet.nodes} ${nodeWord(input.fleet.nodes)}, below the floor of ${group.minNodes}. The floor is held on the fleet's own count, which needs no answer from the cluster.`,
        );
      }

      return {
        force: 'urgency',
        outcome: 'declined',
        saw: 'The cluster could not be asked whether anything is waiting for capacity.',
        did: 'Nothing.',
        why: 'An unanswered cluster is not a quiet one. Until it answers, something may be waiting to run, so nothing was decided and the patient side stayed down. Its floor is met, and that much needed no answer.',
        asks: null,
        shape: null,
        region: null,
        hourlyEur: null,
        considered: [],
        intent: null,
        drain: null,
      };
    }

    if (waiting.count > 0) {
      const settling = withinSettleWindow(waiting, group.settleSeconds);
      if (settling) {
        return {
          force: 'urgency',
          outcome: 'declined',
          saw: sawPending(waiting),
          did: 'Nothing yet.',
          why: settling,
          asks: null,
          shape: null,
          region: null,
          hourlyEur: null,
          considered: [],
          intent: null,
          drain: null,
        };
      }
      return this.fromLadder(
        input,
        urgency,
        'urgency',
        sawPending(waiting),
        input.fleet.nodes >= group.desiredNodes && waiting.keepsData === false,
      );
    }

    if (input.fleet.nodes < group.minNodes) {
      return this.fromLadder(
        input,
        urgency,
        'urgency',
        `The fleet is at ${input.fleet.nodes} ${nodeWord(input.fleet.nodes)}, below the floor of ${group.minNodes}.`,
      );
    }

    const threshold = group.memoryTriggerPercent;
    const memory =
      threshold && this.memory
        ? await this.memory.read(group.id, cluster, threshold, observe)
        : null;
    if (memory?.state === 'short') {
      return this.fromLadder(
        input,
        urgency,
        'urgency',
        `Every machine that takes work has at least ${percentUsed(memory.emptiest)}% of its memory in use, against the ${threshold}% this group adds a node at.`,
        input.fleet.nodes >= group.desiredNodes,
      );
    }
    if (memory?.state === 'uneven') return unevenMemory(memory, threshold);

    const settled = memory?.state === 'calm';
    return {
      ...(await this.opportunity(input, group, cluster, rows)),
      ...(settled ? { memorySettled: true } : {}),
    };
  }

  /**
   * The patient side, which runs only because nothing is waiting.
   *
   * It never raises an alarm where Flui could buy: nobody is held up by it, and
   * an alarm nobody needs is how an autoscaler teaches people to ignore it.
   */
  private async opportunity(
    input: LadderInput,
    group: ScalingGroupEntity,
    cluster: ClusterEntity,
    rows: ClusterNodeEntity[],
  ): Promise<DecisionDraft> {
    const fleet = input.fleet;
    const orders = openOrders(group, fleet.nodes, input);
    const saw = `Nothing is waiting. The fleet is at ${fleet.nodes} nodes against a target of ${group.desiredNodes}.`;

    // A fleet over its target is the same question whether a standing order put
    // the extra machine there or a burst did: one node too many, and the target
    // is the resting point it comes back to.
    if (fleet.nodes > group.desiredNodes && fleet.nodes > group.minNodes) {
      return this.giveBack(input, group, cluster, rows, orders, saw);
    }

    if (!orders.length) {
      return {
        force: 'opportunity',
        outcome: 'declined',
        saw,
        did: 'Nothing.',
        why:
          fleet.nodes >= group.desiredNodes
            ? 'The fleet is at its target and no standing order is open, so there is nothing for the patient side to do.'
            : 'No standing order is open, and being below the target adds nothing on its own — the target is approached when the market allows, never on the clock.',
        asks: null,
        shape: null,
        region: null,
        hourlyEur: null,
        considered: [],
        intent: null,
        drain: null,
      };
    }

    // The ceiling of the patient side is the target, not the maximum: only
    // urgency may reach past what the fleet would like to be.
    //
    // Except for a replacement, which cannot be done at the target at all: it
    // buys the stand-in, then drains and removes the node it stands in for, and
    // is therefore one above the target for as long as that takes. Held to the
    // target it can never take its first step — and the fleet waits for a
    // machine that is refused every minute, for ever, saying only that this
    // force may not go past a number.
    //
    // The hard ceiling still holds: a group with no headroom above its target
    // genuinely cannot replace by buying first, and that is worth saying rather
    // than looking like a market that has nothing.
    const patientCeiling = (order: StandingOrderConfig) =>
      order.kind === 'replace'
        ? Math.min(group.desiredNodes + 1, group.maxNodes)
        : group.desiredNodes;
    // An order in `any` region expands into one rung per region, and the one
    // that wins carries the region it won in to the purchase.
    const tried = orders.flatMap((order) =>
      evaluateStandingOrder(
        { ...input, ceiling: patientCeiling(order) },
        order.shape,
        order.region,
      ).map((rung) => ({ order: { ...order, region: rung.region }, rung })),
    );
    const rungs = tried.map((t) => t.rung);
    const wonAt = rungs.findIndex((rung) => rung.outcome === 'would-buy');

    if (wonAt === -1) {
      const airless = orders.some(
        (order) =>
          order.kind === 'replace' && group.maxNodes <= group.desiredNodes,
      );
      return {
        force: 'opportunity',
        outcome: 'declined',
        saw,
        did: 'Waiting.',
        why: airless
          ? `A replacement adds the stand-in before it drains the node it stands in for, so it needs the fleet to sit one above its target of ${group.desiredNodes} for a while. This group's ceiling is ${group.maxNodes}, which leaves no room for that. Raise the ceiling, or replace the node by hand.`
          : `Nothing the standing orders wait for can be had yet. ${reasonsOf(rungs)}`.trim(),
        asks: null,
        shape: null,
        region: null,
        hourlyEur: null,
        considered: rungs.map(toConsidered),
        intent: null,
        drain: null,
        // Waiting is the mechanism here, so this is not an alarm.
      };
    }

    const { order, rung } = tried[wonAt];
    const losers = rungs
      .filter((_, index) => index !== wonAt)
      .map(toConsidered);

    if (order.kind === 'replace') {
      return this.replacement(input, cluster, rows, order, rung, saw, losers);
    }

    if (!input.group.capability.canProvision) {
      const asks = `${rung.shape} is available in ${rung.region}${priced(rung, input)}. Create one and join it with \`flui node connect\` to reach the target of ${group.desiredNodes} nodes. Flui cannot create a server on ${input.group.provider}.`;
      return {
        force: 'opportunity',
        outcome: 'alerted',
        saw,
        did: 'Raised an alarm naming the machine to attach.',
        why: `The shape this group waits for is available, and creating it is the one step nothing here can take.`,
        asks,
        shape: rung.shape,
        region: rung.region,
        hourlyEur: rung.hourlyEur,
        considered: losers,
        intent: null,
        drain: null,
      };
    }

    return {
      force: 'opportunity',
      outcome: 'declined',
      saw,
      did: `Would add a ${rung.shape} in ${rung.region}${priced(rung, input)}.`,
      why: notActed(input),
      asks: null,
      shape: rung.shape,
      region: rung.region,
      hourlyEur: rung.hourlyEur,
      considered: losers,
      intent: addIntent(rung, input.fleet),
      drain: null,
    };
  }

  /**
   * A replacement, asked in the order that cannot strand a machine: the node has
   * to be emptiable **before** the stand-in is bought. The other order buys
   * first and discovers the refusal afterwards, and then the fleet is one node
   * over for good while the bill is the only thing that mentions it.
   */
  private async replacement(
    input: LadderInput,
    cluster: ClusterEntity,
    rows: ClusterNodeEntity[],
    order: StandingOrderConfig,
    rung: LadderRung,
    saw: string,
    losers: ConsideredCandidate[],
  ): Promise<DecisionDraft> {
    const target = rows.find(
      (row) => row.serverName === order.replaces || row.id === order.replaces,
    );
    if (!target) {
      return {
        force: 'opportunity',
        outcome: 'declined',
        saw,
        did: 'Nothing.',
        why: `This group waits to replace ${order.replaces}, and no node of this fleet goes by that name — most often because the replacement already happened and the order outlived it. Nothing is added for a replacement whose other half does not exist: point the order at another node, or take it out.`,
        asks: null,
        shape: rung.shape,
        region: rung.region,
        hourlyEur: rung.hourlyEur,
        considered: losers,
        intent: null,
        drain: null,
      };
    }

    const drain = await this.drain.check(cluster, target);
    if (!drain) {
      return {
        force: 'opportunity',
        outcome: 'declined',
        saw,
        did: 'Nothing.',
        why: `The cluster could not be asked whether ${target.serverName} can be emptied, and an unanswered cluster is not an empty one. Nothing is added until it answers.`,
        asks: null,
        shape: rung.shape,
        region: rung.region,
        hourlyEur: rung.hourlyEur,
        considered: losers,
        intent: null,
        drain: null,
      };
    }

    if (!drain.ok) {
      return {
        force: 'opportunity',
        outcome: 'declined',
        saw,
        did: 'Nothing.',
        why: `${target.serverName} cannot be emptied, so nothing is added to replace it. ${drainSummary(drain)}`,
        asks: null,
        shape: rung.shape,
        region: rung.region,
        hourlyEur: rung.hourlyEur,
        considered: losers,
        intent: null,
        drain,
      };
    }

    return {
      force: 'opportunity',
      outcome: 'declined',
      saw,
      did: `Would add a ${rung.shape} in ${rung.region}${priced(rung, input)} to replace ${target.serverName}, which can be emptied.`,
      why: notActed(input),
      asks: null,
      shape: rung.shape,
      region: rung.region,
      hourlyEur: rung.hourlyEur,
      considered: losers,
      intent: {
        kind: 'replace',
        shape: rung.shape,
        region: rung.region,
        hourlyEur: rung.hourlyEur,
        node: target.id,
        fleetMonthlyEur: input.fleet.committedMonthlyEur,
        unpricedNodes: input.fleet.unpricedNodes,
        fleetNodes: input.fleet.nodes,
      },
      drain,
    };
  }

  /**
   * The fleet is above its target with nothing waiting, so a machine goes back.
   *
   * Where a standing order named the node to replace, this is that order's
   * second half: the stand-in has arrived and the node it stood in for is the
   * one that goes. Where none did, the fleet simply overshot, and the most
   * expensive worker is what returning to the target is for.
   */
  private async giveBack(
    input: LadderInput,
    group: ScalingGroupEntity,
    cluster: ClusterEntity,
    rows: ClusterNodeEntity[],
    orders: StandingOrderConfig[],
    saw: string,
  ): Promise<DecisionDraft> {
    const words = (did: string, why: string, drain: DrainCheck | null = null) =>
      ({
        force: 'opportunity',
        outcome: 'declined',
        saw,
        did,
        why,
        asks: null,
        shape: null,
        region: null,
        hourlyEur: null,
        considered: [],
        intent: null,
        drain,
      }) as DecisionDraft;

    if (!rows.length) {
      return words(
        'Nothing.',
        `The fleet is above its target of ${group.desiredNodes}, and no node of it is recorded — nothing can be removed by name.`,
      );
    }

    const named = orders.find((order) => order.kind === 'replace')?.replaces;
    const rowOf = (id: string) =>
      rows.find((row) => row.id === id) as ClusterNodeEntity;
    const picked = await firstToEmpty(
      removableInOrder(rows, named ?? null, group.strategy === 'spread'),
      ({ id }) => this.drain.check(cluster, rowOf(id)),
    );
    if (!picked) {
      return words(
        'Nothing.',
        'The fleet is above its target, and every node in it is either the master or already on its way out.',
      );
    }

    const { candidate, drain } = picked;
    const node = rowOf(candidate.id);
    if (!drain) {
      return words(
        'Nothing.',
        `The cluster could not be asked whether ${candidate.name} can be emptied. Nothing is removed on silence.`,
      );
    }

    if (!drain.ok) {
      // Loud rather than quiet, and named as the state it is: a fleet that
      // overshot and cannot come back is paid for every month, and the only
      // place that would otherwise say so is the invoice.
      return {
        force: 'opportunity',
        outcome: 'alerted',
        saw,
        did: 'Raised an alarm: the fleet is above its target and cannot come back on its own.',
        why: `${candidate.name} cannot be emptied. ${drainSummary(drain)}`,
        asks: `${candidate.name} is above the target of ${group.desiredNodes} ${group.desiredNodes === 1 ? 'node' : 'nodes'} and cannot be removed: ${giveBackSentence(giveBackReasons(drain))}. Keep it, or clear what is in the way.`,
        shape: null,
        region: null,
        hourlyEur: candidate.hourlyEur,
        considered: [],
        intent: null,
        drain,
      };
    }

    // Above the target is not the same as spare. A node whose work would have
    // nowhere else to run is kept, and quietly: it is doing its job, and the
    // target is where the fleet rests once the load has gone.
    const fit = await this.drain.roomElsewhere(cluster, node);
    if (!fit) {
      return words(
        'Nothing.',
        `The cluster could not be asked whether the work on ${candidate.name} would fit on the machines that stay. Nothing is removed on silence.`,
        drain,
      );
    }
    if (!fit.fits) {
      return words(`Kept ${candidate.name}.`, fitSummary(fit), drain);
    }
    const kept = await this.memoryKeeps(group, cluster, node);
    if (kept) return words(`Kept ${candidate.name}.`, kept, drain);

    return {
      force: 'opportunity',
      outcome: 'declined',
      saw,
      did: `Would remove ${candidate.name}, which can be emptied and whose work fits on the machines that stay, bringing the fleet to ${input.fleet.nodes - 1} against a target of ${group.desiredNodes}.`,
      why: notActed(input),
      asks: null,
      shape: node.serverType ?? null,
      region: node.region ?? null,
      hourlyEur: candidate.hourlyEur,
      considered: [],
      intent: {
        kind: 'remove',
        shape: node.serverType ?? null,
        region: node.region ?? null,
        hourlyEur: candidate.hourlyEur,
        node: candidate.id,
        fleetMonthlyEur: input.fleet.committedMonthlyEur,
        unpricedNodes: input.fleet.unpricedNodes,
        fleetNodes: input.fleet.nodes,
        // A standing order named this node, so taking it out finishes a
        // replacement rather than trimming an overshoot.
        completesReplacement: Boolean(named) && candidate.name === named,
      },
      drain,
    };
  }

  /**
   * Why the memory in use keeps a node, or null when it may go. What apps
   * reserve can fit on the machines that stay while what they use does not, and
   * the node would be bought again minutes later.
   */
  private async memoryKeeps(
    group: ScalingGroupEntity,
    cluster: ClusterEntity,
    node: ClusterNodeEntity,
  ): Promise<string | null> {
    const threshold = group.memoryTriggerPercent;
    if (!threshold || !this.memory) return null;
    const after = await this.memory.withoutNode(cluster, node, threshold);
    if (!after) {
      return `The cluster could not be asked how much memory is in use, so nothing says the machines that stay can take what runs on ${node.serverName}.`;
    }
    if (after.fits) return null;
    return `Without it the machines that stay would come too close to the ${threshold}% of memory at which this group adds a node again. It goes back once at least ${RETURN_GAP_POINTS} points are left.`;
  }

  private fromLadder(
    input: LadderInput,
    result: LadderResult,
    force: ScalingForce,
    saw: string,
    temporary = false,
  ): DecisionDraft {
    const considered = result.rungs
      .filter((rung) => rung !== result.chosen)
      .map(toConsidered);

    if (result.chosen) {
      return {
        force,
        outcome: 'declined',
        saw,
        did: `Would add a ${result.chosen.shape} in ${result.chosen.region}${priced(result.chosen, input)}.`,
        why: notActed(input),
        asks: null,
        shape: result.chosen.shape,
        region: result.chosen.region,
        hourlyEur: result.chosen.hourlyEur,
        considered,
        intent: {
          ...addIntent(result.chosen, input.fleet),
          ...(temporary ? { temporary } : {}),
        },
        drain: null,
      };
    }

    const alarm = result.rungs[result.rungs.length - 1];
    const grid = input.group.capability.hasCatalogue
      ? everyCandidate(input)
      : [];
    return {
      force,
      outcome: 'alerted',
      saw,
      did: input.group.capability.canProvision
        ? 'Raised an alarm: no rung of the ladder could be taken.'
        : 'Raised an alarm, which is the whole of what this provider allows.',
      why: reasonsOf(result.rungs),
      asks: result.asks,
      shape: alarm.shape,
      region: alarm.region,
      hourlyEur: alarm.hourlyEur,
      considered: grid.length
        ? [...grid, ...considered.filter((c) => c.outcome === 'alert')]
        : considered,
      intent: null,
      drain: null,
    };
  }

  private async ladderInput(
    group: ScalingGroupEntity,
    cluster: ClusterEntity,
    capability: ProviderScalingCapability,
    fleet: FleetFacts,
    demand: PendingDemand | null,
    ceiling: number,
    rows?: ClusterNodeEntity[],
  ): Promise<LadderInput> {
    const shapes: ShapeFactsReading = capability.hasCatalogue
      ? await this.shapes.read(cluster.provider)
      : { shapes: [], read: false };
    const priced = rows
      ? fleetOf(
          rows,
          { nodes: cluster.nodeCount ?? 0, shape: cluster.nodeSize ?? null },
          shapes,
        )
      : fleet;
    const catalogue = capability.hasCatalogue
      ? await this.catalogue.read(cluster.provider)
      : unreadCatalogue(cluster.provider, 'no-market');
    const onNodes = priced.shapes.length
      ? priced.shapes
      : [cluster.nodeSize].filter((shape): shape is string => Boolean(shape));
    // Only a waiting app is weighed against what a new node holds, so only
    // then is the cluster asked how much of a node the system takes.
    const reserve =
      demand && rows && this.reserves
        ? await this.reserves.read(cluster, rows, shapes.shapes)
        : null;

    return {
      ...(reserve ? { reserve } : {}),
      architecture: fleetArchitecture(onNodes, shapes.shapes),
      group: {
        provider: cluster.provider,
        regions: group.regions ?? [],
        shapes: group.shapes ?? [],
        strategy: group.strategy,
        hourlyBillingOnly: group.hourlyBillingOnly,
        maxMonthlyCost: group.maxMonthlyCost,
        requirement: group.requirement ?? null,
        capability,
      },
      clusterRegion: cluster.region,
      reachableRegions: await this.groups.buyableFor(cluster),
      ceiling,
      fleet: priced,
      demand,
      shapes,
      catalogue,
    };
  }

  /**
   * A server Flui stopped waiting for can still join, minutes later, and be
   * given work. So the cluster is asked before one is called lost, and without
   * its answer none is.
   */
  private async neverArrived(
    cluster: ClusterEntity,
    recorded: ClusterNodeEntity[],
  ): Promise<ClusterNodeEntity | null> {
    const awaited = recorded.filter(neverJoined);
    if (!awaited.length) return null;
    const present = await this.drain.nodesOf(cluster);
    if (!present) return null;
    for (const row of awaited) {
      if (!present.get(row.serverName)) continue;
      row.status = NodeStatus.READY;
      const { joinError: _late, ...metadata } = row.metadata ?? {};
      row.metadata = metadata;
      await this.nodes.save(row);
    }
    return awaited.find((row) => !present.has(row.serverName)) ?? null;
  }

  private fleetRows(cluster: ClusterEntity): Promise<ClusterNodeEntity[]> {
    return this.nodes.find({
      where: { clusterId: cluster.id, status: Not(NodeStatus.DELETING) },
    });
  }
}

const NOT_ACTED =
  'Nothing acts on a scaling decision here: the machine was not created, and it will not be until somebody adds one.';

/**
 * The winning rung cleared the ceiling, and on a partly priced fleet that is
 * the weaker of the two things the check can say — so the decision carries what
 * the figure was, rather than the reader taking silence for certainty.
 */
function notActed(input: LadderInput): string {
  const floor = budgetFloorNote(input);
  return floor ? `${NOT_ACTED} ${floor}` : NOT_ACTED;
}

/** One machine is full and another is not: apps move, nothing is bought. */
function unevenMemory(memory: MemoryOfFleet, threshold: number): DecisionDraft {
  const { fullest, emptiest, toMove } = memory;
  const saw = `${fullest.name} has ${percentUsed(fullest)}% of its memory in use and ${emptiest.name} has ${percentUsed(emptiest)}%, against the ${threshold}% this group acts at.`;
  const draft = {
    force: 'opportunity' as const,
    saw,
    asks: null,
    shape: null,
    region: null,
    hourlyEur: null,
    considered: [],
    intent: null,
    drain: null,
  };
  if (!toMove.length) {
    return {
      ...draft,
      outcome: 'declined',
      did: 'Nothing.',
      why: `Nothing on ${fullest.name} can start again elsewhere right now: what runs there keeps its data on it, belongs to Flui, or started moments ago.`,
    };
  }
  return {
    ...draft,
    outcome: 'declined',
    did: `Would start ${toMove.map((app) => app.app).join(', ')} again on ${emptiest.name}.`,
    why: `${fullest.name} is short of memory and ${emptiest.name} has room. Only apps that keep nothing on the machine move.`,
    relief: { fullest: fullest.name, apps: toMove },
  };
}

/**
 * A server that was bought and never became part of the cluster. It holds no
 * work and does not count towards the fleet, but it is billed.
 */
function neverJoined(row: ClusterNodeEntity): boolean {
  return (
    row.nodeType !== NodeType.MASTER &&
    row.status === NodeStatus.ERROR &&
    row.metadata?.joinError?.neverJoined === true
  );
}

/**
 * Before anything else, waiting work included: the next purchase would meet the
 * same limits with a useless machine already counted against the bill.
 */
function giveBackNeverJoined(
  node: ClusterNodeEntity,
  input: LadderInput,
): DecisionDraft {
  return {
    force: 'opportunity',
    outcome: 'declined',
    saw: `${node.serverName} was added and never joined the cluster. It is billed and runs nothing.`,
    did: `Would remove ${node.serverName}, which never joined the cluster.`,
    why: notActed(input),
    asks: null,
    shape: node.serverType ?? null,
    region: node.region ?? null,
    hourlyEur: node.hourlyPriceEur ?? null,
    considered: [],
    intent: {
      kind: 'remove',
      shape: node.serverType ?? null,
      region: node.region ?? null,
      hourlyEur: node.hourlyPriceEur ?? null,
      node: node.id,
      neverJoined: true,
      fleetMonthlyEur: input.fleet.committedMonthlyEur,
      unpricedNodes: input.fleet.unpricedNodes,
      fleetNodes: input.fleet.nodes,
    },
    drain: null,
  };
}

const nodeWord = (count: number): string => (count === 1 ? 'node' : 'nodes');

function sawPending(waiting: UnschedulablePods): string {
  const largest = waiting.largestRequest;
  const oldest =
    waiting.oldestWaitingSeconds === null
      ? 'for an unknown time'
      : `for ${waiting.oldestWaitingSeconds}s`;
  const what = largest
    ? ` The biggest needs ${largest.cpuMillicores}m and ${largest.memoryMi}Mi (${largest.app}).`
    : '';
  return `${thing(waiting.count)} with nowhere to run, waiting ${oldest}.${what}`;
}

/**
 * The one wait on the urgent path, and it is not patience: it never waits for a
 * cheaper shape, only to be sure the pod is genuinely stuck rather than caught
 * mid-schedule — another pod terminating, a drain finishing, the scheduler
 * halfway round.
 */
function withinSettleWindow(
  waiting: UnschedulablePods,
  settleSeconds: number,
): string | null {
  const oldest = waiting.oldestWaitingSeconds;
  // A pod that cannot be dated cannot be held: refusing to act on an unknown
  // age would turn a missing timestamp into an indefinite wait.
  if (oldest === null) return null;
  if (oldest >= settleSeconds) return null;
  return `The oldest has waited ${oldest}s of the ${settleSeconds}s this group waits before adding a node — long enough to be sure it is really stuck, and not just starting.`;
}

/** What a person would count: the things they deployed, not the units underneath. */
function thing(count: number): string {
  return count === 1 ? '1 app' : `${count} apps`;
}

function heldBecause(waiting: UnschedulablePods | null): string | null {
  if (!waiting) {
    return 'The cluster could not be asked whether anything is waiting, so urgency cannot be ruled out and no standing order runs.';
  }
  if (waiting.count > 0) {
    return `${thing(waiting.count)} with nowhere to run. Urgency always wins, and no standing order runs while one is waiting.`;
  }
  return null;
}

function demandOf(waiting: UnschedulablePods | null): PendingDemand | null {
  const largest = waiting?.largestRequest;
  if (!largest) return null;
  return {
    name: largest.app,
    cpuMillicores: largest.cpuMillicores,
    memoryMi: largest.memoryMi,
  };
}

function toPreview(
  groupId: string,
  waiting: UnschedulablePods | null,
  held: string | null,
  result: LadderResult,
  input: LadderInput,
): ScalingPreviewDto {
  const demand = demandOf(waiting);
  return {
    groupId,
    currency: currencyOf(input.group.provider),
    pending: demand
      ? {
          app: demand.name,
          cpu: `${demand.cpuMillicores}m`,
          memory: `${demand.memoryMi}Mi`,
        }
      : null,
    opportunityHeldBecause: held,
    ladder: result.chosen ? result.rungs : fullLadder(input, result.rungs),
    chosen: result.chosen,
    asks: result.asks,
    blocked: result.chosen ? null : alarmBlock(input),
    room: null,
    giveBack: null,
  };
}

/**
 * With nothing to buy, every machine in every region, as the alarm's sentence
 * weighs them, then the alarm itself — a table shorter than the sentence beside
 * it leaves a person wondering about the rest.
 */
function fullLadder(input: LadderInput, rungs: LadderRung[]): LadderRung[] {
  if (!input.group.capability.hasCatalogue) return rungs;
  const grid = everyCandidate(input).map((c, index) => ({
    step: index + 1,
    describes: `${c.shape} in ${c.region}`,
    shape: c.shape,
    region: c.region,
    hourlyEur: c.hourlyEur,
    outcome: c.outcome,
    note: c.note,
  }));
  const alarm = rungs
    .filter((rung) => rung.outcome === 'alert')
    .map((rung) => ({
      ...rung,
      step: grid.length + 1,
    }));
  return grid.length ? [...grid, ...alarm] : rungs;
}

/** A purchase, with everything the thing that buys would need to weigh it. */
function addIntent(rung: LadderRung, fleet: FleetFacts): ScalingIntent {
  return {
    kind: 'add',
    shape: rung.shape,
    region: rung.region,
    hourlyEur: rung.hourlyEur,
    node: null,
    fleetMonthlyEur: fleet.committedMonthlyEur,
    unpricedNodes: fleet.unpricedNodes,
    fleetNodes: fleet.nodes,
  };
}

function toConsidered(rung: LadderRung): ConsideredCandidate {
  return {
    shape: rung.shape,
    region: rung.region,
    hourlyEur: rung.hourlyEur,
    outcome: rung.outcome,
    note: rung.note,
  };
}

function priced(rung: LadderRung, input: LadderInput): string {
  const currency = currencyOf(input.group.provider);
  return pricePhrase(rung, input.shapes, currency) ?? ' (no price published)';
}

/**
 * The orders the patient side has open. Where none is written and the fleet
 * sits below its target, the target is itself an order to expand — otherwise
 * `desired` would be a number nothing ever reads.
 */
function openOrders(
  group: ScalingGroupEntity,
  nodes: number,
  input: LadderInput,
): StandingOrderConfig[] {
  // An expansion is written to bring the fleet up to its target, and the
  // patient side may not go past the target anyway: once there it has nothing
  // left to buy, only to be closed.
  const declared = (group.standingOrders ?? []).filter(
    (order) =>
      order.wanted > 0 &&
      (order.kind === 'replace' || nodes < group.desiredNodes),
  );
  if (declared.length) return declared;
  if (nodes >= group.desiredNodes) return [];

  const shape = input.group.shapes[0];
  const region = input.group.regions[0] ?? input.clusterRegion;
  if (!shape) return [];
  return [
    {
      kind: 'expand',
      shape,
      region,
      wanted: group.desiredNodes - nodes,
      replaces: null,
    },
  ];
}
