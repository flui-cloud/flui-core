import {
  ConflictException,
  Injectable,
  Logger,
  Optional,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Not, Repository } from 'typeorm';
import {
  ClusterEntity,
  ClusterStatus,
} from '../../clusters/entities/cluster.entity';
import { ScalingGroupEntity } from '../entities/scaling-group.entity';
import { ClusterNodeEntity } from '../../clusters/entities/cluster-node.entity';
import { ScalingDecisionEntity } from '../entities/scaling-decision.entity';
import {
  ScalingAssessment,
  ScalingEngineService,
} from './scaling-engine.service';
import { Actuation, ScalingActuatorService } from './scaling-actuator.service';
import { ScalingAlarmService } from './scaling-alarm.service';
import { MemoryPressureService } from './memory-pressure.service';
import { ScalingBellService } from '../../clusters/services/scaling-bell.service';
import { clusterNotFound, groupNotFound } from '../scaling-errors';
import { NOT_ENGINE_FORCES } from '../scaling.core';

/**
 * How long the same answer stays the same answer.
 *
 * A decision is a resource somebody reads, not a log line: repeating "still
 * nothing to do" every tick would bury the row that says something. The row is
 * rewritten when the answer changes, and once an hour otherwise so a reader can
 * see the loop is alive.
 */
const REPEAT_SECONDS = 3600;

/**
 * One pass over every scaling group: it decides, it writes down what it decided,
 * and — where a group was set to act rather than to decide — it acts.
 *
 * The two halves stay separate all the way down. The engine cannot spend: it
 * produces words and, at most, an intent. Only the actuator can act on one, and
 * only through gates an API call cannot widen. On the providers where Flui
 * cannot create a server nothing changes at all: deciding without acting *is*
 * the alarm there, and the alarm names the shape and the price where a
 * catalogue publishes them and what a machine has to hold where none does.
 */
@Injectable()
export class ScalingReconcilerService {
  private readonly logger = new Logger(ScalingReconcilerService.name);

  constructor(
    @InjectRepository(ScalingGroupEntity)
    private readonly groups: Repository<ScalingGroupEntity>,
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
    @InjectRepository(ScalingDecisionEntity)
    private readonly decisions: Repository<ScalingDecisionEntity>,
    private readonly engine: ScalingEngineService,
    private readonly actuator: ScalingActuatorService,
    private readonly alarms: ScalingAlarmService,
    private readonly bell: ScalingBellService,
    @InjectRepository(ClusterNodeEntity)
    private readonly nodes: Repository<ClusterNodeEntity>,
    @Optional() private readonly memory?: MemoryPressureService,
  ) {}

  async reconcileAll(): Promise<number> {
    const groups = await this.groups.find({ order: { createdAt: 'ASC' } });
    if (!groups.length) return 0;

    const clusters = await this.clusters.find({
      where: {
        id: In([...new Set(groups.map((group) => group.clusterId))]),
        // A cluster on its way out is skipped as firmly as one already gone.
        // Its groups are swept as part of the teardown, and a pass that read
        // them a moment earlier would write a decision about a group that no
        // longer exists — an orphan created by the very tick that should have
        // stood down.
        status: Not(In([ClusterStatus.DELETED, ClusterStatus.DELETING])),
      },
    });
    const byId = new Map(clusters.map((cluster) => [cluster.id, cluster]));

    let written = 0;
    for (const group of groups) {
      const cluster = byId.get(group.clusterId);
      // A group whose cluster is gone or being deleted decides nothing: there
      // is no fleet to size and no pod that could be waiting on one.
      if (!cluster) continue;
      try {
        if (await this.reconcile(group, cluster)) written += 1;
      } catch (err) {
        this.logger.error(
          `Scaling group ${group.id} could not be assessed: ${(err as Error).message}`,
        );
      }
    }
    return written;
  }

  async reconcile(
    group: ScalingGroupEntity,
    cluster: ClusterEntity,
  ): Promise<boolean> {
    const assessment = await this.engine.assess(group, cluster, {
      observe: true,
    });
    if (assessment.memorySettled) await this.settleMemory(group, cluster);
    const acted =
      (await this.actuator.act(group, cluster, assessment)) ??
      (await this.balanceMemory(group, cluster, assessment));
    if (
      assessment.fulfilledExpansions ||
      assessment.fulfilledReplacements?.length
    ) {
      await this.closeFulfilled(group, assessment);
    }

    // Something happened to a machine, and that is never a repeat of anything:
    // the window below exists to stop a standing answer from being restated,
    // not to swallow the row that says money was spent.
    const happened = Boolean(acted?.operationId || acted?.moved?.length);
    if (!happened && (await this.alreadySaid(assessment, acted))) {
      return false;
    }

    const row = rowOf(assessment, acted);
    const saved = await this.decisions.save(this.decisions.create(row));
    await this.bell.ring(saved);

    // Out of the log and onto the alert rail, so the one case that needs a
    // person reaches one instead of waiting to be found.
    await this.alarms.publish(group, row);
    return true;
  }

  /** Before anything else is tried: a removal on hold must not keep the mark on. */
  private async settleMemory(
    group: ScalingGroupEntity,
    cluster: ClusterEntity,
  ): Promise<void> {
    if (!this.memory || group.provision !== 'automatic') return;
    try {
      await this.memory.settle(cluster);
    } catch (err) {
      this.logger.warn(
        `Could not clear the memory mark on ${cluster.name}: ${(err as Error).message}`,
      );
    }
  }

  /**
   * Moves apps off a machine short of memory, on a group that acts on its own.
   * Nothing is bought here, so none of the actuator's gates apply; the consent
   * does, because an app with one copy stops for the seconds it takes to start.
   */
  private async balanceMemory(
    group: ScalingGroupEntity,
    cluster: ClusterEntity,
    assessment: ScalingAssessment,
  ): Promise<Actuation | null> {
    if (!this.memory || group.provision !== 'automatic') return null;
    const relief = assessment.relief;
    if (!relief) return null;
    const moved = await this.memory.relieve(
      cluster,
      relief.fullest,
      relief.apps,
    );
    if (!moved.length) return null;
    return {
      outcome: assessment.outcome,
      did: `Started ${moved.join(', ')} again, away from ${relief.fullest}.`,
      why: assessment.why,
      asks: null,
      operationId: null,
      moved,
    };
  }

  /**
   * One purchase a person approved on a group that does not buy on its own.
   *
   * The engine decides exactly as on a pass and every gate of the actuator
   * still holds — the ceilings, a purchase in flight, a failed one, the
   * network; only the consent comes from the person instead of the group's
   * mode, and the mode is left as it was.
   */
  async approvePurchase(
    groupId: string,
    expected: { shape: string; region: string },
    by: string,
  ): Promise<ScalingDecisionEntity> {
    const group = await this.groups.findOne({ where: { id: groupId } });
    if (!group) throw groupNotFound(groupId);
    const cluster = await this.clusters.findOne({
      where: { id: group.clusterId },
    });
    if (!cluster) throw clusterNotFound(group.clusterId);

    const assessed = await this.engine.assess(group, cluster);
    const assessment = withProposal(assessed);
    const intent = assessment.intent;
    if (!intent || intent.kind === 'remove') {
      throw new ConflictException(
        `There is nothing to add right now: ${assessment.did}`,
      );
    }
    if (intent.shape !== expected.shape || intent.region !== expected.region) {
      throw new ConflictException(
        `The proposal changed since the page was read: it is now a ${intent.shape} in ${intent.region}. Nothing was added.`,
      );
    }

    const consented = {
      ...group,
      provision: 'automatic',
    } as ScalingGroupEntity;
    const acted = await this.actuator.act(consented, cluster, assessment, true);
    if (!acted?.operationId) {
      throw new ConflictException(
        `Nothing was added: ${acted?.why ?? assessment.why}`,
      );
    }

    const row = rowOf(assessment, {
      ...acted,
      did: `${acted.did} Approved by ${by}.`,
      why: `${by} approved adding this one node; the group stays manual and adds nothing else on its own.`,
    });
    const saved = await this.decisions.save(this.decisions.create(row));
    await this.bell.ring(saved);
    return saved;
  }

  /**
   * What approving would buy right now, read without buying it: the same
   * question {@link approvePurchase} asks before it acts.
   */
  async proposedPurchase(groupId: string): Promise<{
    shape: string | null;
    region: string | null;
    hourlyEur: number | null;
    saw: string;
    did: string;
  }> {
    const group = await this.groups.findOne({ where: { id: groupId } });
    if (!group) throw groupNotFound(groupId);
    const cluster = await this.clusters.findOne({
      where: { id: group.clusterId },
    });
    if (!cluster) throw clusterNotFound(group.clusterId);
    const { intent, saw, did } = withProposal(
      await this.engine.assess(group, cluster),
    );
    if (!intent || intent.kind === 'remove') {
      return { shape: null, region: null, hourlyEur: null, saw, did };
    }
    const { shape, region, hourlyEur } = intent;
    return { shape, region, hourlyEur, saw, did };
  }

  /**
   * One node a person approved giving back, on a group that does not act on
   * its own. The engine names the node as on a pass; if it names another one
   * now, nothing is removed and the answer says which.
   */
  async approveRemoval(
    groupId: string,
    expected: { node: string },
    by: string,
  ): Promise<ScalingDecisionEntity> {
    const group = await this.groups.findOne({ where: { id: groupId } });
    if (!group) throw groupNotFound(groupId);
    const cluster = await this.clusters.findOne({
      where: { id: group.clusterId },
    });
    if (!cluster) throw clusterNotFound(group.clusterId);

    const assessment = await this.engine.assess(group, cluster);
    const intent = assessment.intent;
    if (intent?.kind !== 'remove' || !intent.node) {
      throw new ConflictException(
        `There is nothing to remove right now: ${assessment.did}`,
      );
    }
    const named = await this.nodeName(intent.node);
    if (expected.node !== intent.node && expected.node !== named) {
      throw new ConflictException(
        `The group would now remove ${named ?? intent.node}, not ${expected.node}. Nothing was removed.`,
      );
    }

    const consented = {
      ...group,
      provision: 'automatic',
    } as ScalingGroupEntity;
    const acted = await this.actuator.act(consented, cluster, assessment, true);
    if (!acted?.operationId) {
      throw new ConflictException(
        `Nothing was removed: ${acted?.why ?? assessment.why}`,
      );
    }

    const row = rowOf(assessment, {
      ...acted,
      did: `${acted.did} Approved by ${by}.`,
      why: `${by} approved removing this node; the group stays manual and removes nothing else on its own.`,
    });
    const saved = await this.decisions.save(this.decisions.create(row));
    await this.bell.ring(saved);
    return saved;
  }

  private async nodeName(nodeId: string): Promise<string | null> {
    const node = await this.nodes.findOne({ where: { id: nodeId } });
    return node?.serverName ?? null;
  }

  /**
   * An expansion that brought the fleet to its target is done, and so is a
   * replacement whose node has left the fleet; neither stays listed as open.
   */
  private async closeFulfilled(
    group: ScalingGroupEntity,
    assessment: Pick<
      ScalingAssessment,
      'fulfilledExpansions' | 'fulfilledReplacements'
    >,
  ): Promise<void> {
    const gone = new Set(assessment.fulfilledReplacements ?? []);
    const remaining = (group.standingOrders ?? []).filter(
      (order) =>
        !(assessment.fulfilledExpansions && order.kind === 'expand') &&
        !(
          order.kind === 'replace' &&
          order.replaces &&
          gone.has(order.replaces)
        ),
    );
    await this.groups.update(group.id, { standingOrders: remaining });
  }

  private async alreadySaid(
    assessment: ScalingAssessment,
    acted: Actuation | null,
  ): Promise<boolean> {
    const last = await this.decisions.findOne({
      where: { groupId: assessment.groupId, force: Not(In(NOT_ENGINE_FORCES)) },
      order: { at: 'DESC' },
    });
    if (!last) return false;
    if (Date.now() - last.at.getTime() >= REPEAT_SECONDS * 1000) return false;
    return (
      last.force === assessment.force &&
      last.outcome === (acted?.outcome ?? assessment.outcome) &&
      last.why === (acted?.why ?? assessment.why) &&
      (last.shape ?? null) === assessment.shape &&
      (last.region ?? null) === assessment.region
    );
  }
}

function rowOf(
  assessment: ScalingAssessment,
  acted: Actuation | null,
): Partial<ScalingDecisionEntity> {
  return {
    groupId: assessment.groupId,
    clusterId: assessment.clusterId,
    at: new Date(),
    force: assessment.force,
    outcome: acted?.outcome ?? assessment.outcome,
    saw: assessment.saw,
    did: acted?.did ?? assessment.did,
    why: acted?.why ?? assessment.why,
    asks: acted ? acted.asks : assessment.asks,
    shape: assessment.shape,
    region: assessment.region,
    hourlyPriceEur: assessment.hourlyEur,
    considered: assessment.considered,
    pendingPods: assessment.pendingPods,
    drain: assessment.drain,
    operationId: acted?.operationId ?? null,
  };
}

/**
 * The settle window is the engine making sure a pod is really stuck before it
 * spends on its own. A person approving has already decided that, so the
 * machine the ladder chose for what is waiting is the proposal, window or not.
 */
function withProposal(assessment: ScalingAssessment): ScalingAssessment {
  if (assessment.intent) return assessment;
  const chosen = assessment.preview.chosen;
  if (!assessment.preview.pending || !chosen?.shape || !chosen.region) {
    return assessment;
  }
  return {
    ...assessment,
    outcome: 'added',
    did: `Would add a ${chosen.shape} in ${chosen.region}.`,
    shape: chosen.shape,
    region: chosen.region,
    hourlyEur: chosen.hourlyEur,
    intent: {
      kind: 'add',
      shape: chosen.shape,
      region: chosen.region,
      hourlyEur: chosen.hourlyEur,
      node: null,
      fleetMonthlyEur: 0,
      unpricedNodes: 0,
      fleetNodes: 0,
    },
  };
}
