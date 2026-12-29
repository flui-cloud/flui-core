import { ForbiddenException, Inject, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ApplicationAccessService } from '../../applications/services/application-access.service';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { CatalogInstallEntity } from '../../catalog/entities/catalog-install.entity';
import {
  ClusterEntity,
  ClusterStatus,
} from '../../infrastructure/clusters/entities/cluster.entity';
import { isGone } from '../../infrastructure/clusters/utils/cluster-lifecycle.util';
import {
  holding,
  isStuck,
  leavesNow,
  nextTryAt,
  sinceFirstSeen,
} from '../core/instance-removal.core';
import { StackInstanceState } from '../core/stack-instance-state.core';
import { StackInstanceEntity } from '../entities/stack-instance.entity';
import {
  HeldInstance,
  StackInstancesRepository,
} from '../repositories/stack-instances.repository';
import { plainly } from '../plain-reason';
import { instanceNotFound, stackConflict } from '../stack-errors';
import {
  STACK_INSTANCE_NOT_BLOCKED_CODE,
  STACK_INSTANCE_WAITS_FOR_BACKUP_CODE,
} from './removal-errors';
import {
  LAST_BACKUP,
  LAST_BACKUP_CHOICES,
  TRY_ENDS_MS,
  whyLastBackupWaits,
} from '../last-backup/last-backup.core';
import { InstanceAddressesRemoval } from './instance-addresses.removal';
import { InstanceBelongingsRemoval } from './instance-belongings.removal';
import { InstanceBuildsRemoval } from './instance-builds.removal';
import { InstanceCopiesRemoval } from './instance-copies.removal';
import { InstanceCredentialsRemoval } from './instance-credentials.removal';
import { InstanceMembersRemoval } from './instance-members.removal';
import { InstanceOutside } from './instance-outside';
import { InstanceOwnership } from './instance-ownership';
import { InstanceSpaceRemoval } from './instance-space.removal';
import {
  FINAL_BACKUP_PORT,
  FinalBackupPort,
  FinalBackupWait,
  Remain,
  RemovalScope,
} from './removal-scope';

/** Longer than any one step takes: it is renewed between them. */
const HOLD_MS = 5 * 60_000;

export interface RemovalOutcome {
  state: StackInstanceState;
  /** Something is still to be done: ask again, soon or at the next periodic check. */
  again: boolean;
}

interface Step {
  /** Read after "Flui could not". */
  does: string;
  run: (scope: RemovalScope) => Promise<Remain[]>;
  /** Whether the steps after it wait for what it left. */
  first?: (left: Remain[]) => boolean;
}

/**
 * Takes a temporary instance from `removing` to `removed`, one pass at a time.
 *
 * A pass always starts from the first step, and a step finds nothing to do
 * once it is done: that is the whole of how it resumes, wherever it was cut
 * short. Only a pass that finds nothing left anywhere ends the removal. It
 * never begins one: an instance somebody still wants is not touched.
 */
@Injectable()
export class InstanceRemovalService {
  private readonly logger = new Logger(InstanceRemovalService.name);

  constructor(
    private readonly instances: StackInstancesRepository,
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
    @InjectRepository(ApplicationEntity)
    private readonly applications: Repository<ApplicationEntity>,
    @InjectRepository(CatalogInstallEntity)
    private readonly installs: Repository<CatalogInstallEntity>,
    private readonly access: ApplicationAccessService,
    private readonly ownership: InstanceOwnership,
    private readonly builds: InstanceBuildsRemoval,
    private readonly credentials: InstanceCredentialsRemoval,
    private readonly addresses: InstanceAddressesRemoval,
    private readonly members: InstanceMembersRemoval,
    private readonly belongings: InstanceBelongingsRemoval,
    private readonly space: InstanceSpaceRemoval,
    private readonly outside: InstanceOutside,
    private readonly copies: InstanceCopiesRemoval,
    @Inject(FINAL_BACKUP_PORT)
    private readonly finalBackup: FinalBackupPort,
  ) {}

  /** One pass. Safe to call again, and by two at once: the second one is told to come back. */
  async advance(id: string): Promise<RemovalOutcome> {
    const before = await this.outcome(id);
    const held = before.again && (await this.instances.hold(id, HOLD_MS));
    if (!held) return before;
    try {
      await this.pass(held);
    } finally {
      await this.instances.release(held);
    }
    return this.outcome(id);
  }

  /**
   * The removals it is time to look at again. An instance whose cluster is
   * gone is asked to go first: nothing of it runs any more.
   */
  async due(now = new Date()): Promise<string[]> {
    for (const clusterId of await this.instances.clustersInUse()) {
      const cluster = await this.clusters.findOne({ where: { id: clusterId } });
      if (cluster && isGone(cluster)) {
        await this.instances.requestRemovalOn(clusterId);
      }
    }
    return (await this.instances.leaving())
      .filter((instance) => nextTryAt(instance) <= now)
      .map((instance) => instance.id);
  }

  /** An administrator stops waiting. What is left stays listed, and is still looked at. */
  async abandon(
    id: string,
    user: AuthenticatedUser | undefined,
  ): Promise<StackInstanceEntity> {
    const instance = await this.instances.findById(id);
    if (!instance) throw instanceNotFound();
    await this.access.assertCanOnInstance(user, 'delete', instance);
    if (!user?.isAdmin) {
      throw new ForbiddenException(
        'Only an administrator can stop waiting for a removal, because what is left keeps using the cluster.',
      );
    }
    const waits = whyLastBackupWaits(instance, await this.instances.dataOf(id));
    if (waits) {
      throw stackConflict(
        STACK_INSTANCE_WAITS_FOR_BACKUP_CODE,
        `Nothing of this instance was removed yet, because its last backup could not be made. ${waits} ${LAST_BACKUP_CHOICES}`,
      );
    }
    if (!(await this.instances.abandon(id))) {
      throw stackConflict(
        STACK_INSTANCE_NOT_BLOCKED_CODE,
        'Only a removal that is blocked can be given up. This one is not blocked now.',
      );
    }
    return this.instances.findById(id);
  }

  private async pass(held: HeldInstance): Promise<void> {
    const scope = await this.scopeOf(held);
    if (!scope) return;
    const { instance, cluster } = scope;
    if (cluster.status === ClusterStatus.DELETING && !cluster.deletedAt) {
      await this.instances.note(held, {
        lastError: `${cluster.name} is being deleted, and this instance goes with it.`,
      });
      return;
    }
    if (await this.waitsForLastBackup(held, scope)) return;
    instance.remains = instance.remains.filter((r) => r.kind !== LAST_BACKUP);
    const left: Remain[] = [];
    for (const step of this.stepsFor(scope, held)) {
      let found: Remain[];
      try {
        found = await step.run(scope);
      } catch (error) {
        const why = plainly(
          this.logger,
          `Removal of ${instance.id} not finished: could not ${step.does}`,
          error,
        );
        await this.instances.note(held, {
          lastError: `Flui could not ${step.does}, and keeps trying. ${why}`,
        });
        return;
      }
      left.push(...found);
      if (!(await this.instances.keep(held, HOLD_MS))) return;
      if (found.length && !(await this.write(held, scope, left))) return;
      if (step.first?.(found)) break;
    }
    await this.conclude(held, scope, left);
  }

  private stepsFor(
    { cluster, clusterGone }: RemovalScope,
    held: HeldInstance,
  ): Step[] {
    const steps: Step[] = [
      { does: 'stop its builds', run: (s) => this.builds.clear(s) },
      {
        does: 'take back its access keys',
        run: (s) => this.credentials.clear(s),
      },
    ];
    const onCluster = (...some: Step[]) => (clusterGone ? [] : some);
    return [
      ...steps,
      ...onCluster(
        {
          does: `reach ${cluster.name}`,
          run: async (s) => {
            await this.space.assertAnswers(s);
            return [];
          },
        },
        {
          does: 'stop what copies the data of the original',
          run: (s) => this.copies.clear(s, held),
        },
        {
          does: 'stop the jobs on its data',
          run: (s) => this.space.clearJobs(s),
        },
      ),
      {
        does: 'look for DNS records left behind',
        run: (s) => this.addresses.offTheBooks(s),
      },
      {
        does: 'remove its addresses',
        run: (s) => this.addresses.clear(s),
        first: (left) => holding(left).length > 0,
      },
      {
        does: 'remove its applications',
        run: (s) => this.members.clear(s),
        first: (left) => left.length > 0,
      },
      {
        does: 'remove its messages and images',
        run: (s) => this.belongings.clear(s),
      },
      ...onCluster(
        {
          does: `remove its space from ${cluster.name}`,
          run: (s) => this.space.clear(s),
        },
        {
          does: `check what is left on ${cluster.name}`,
          run: (s) => this.space.elsewhere(s),
        },
      ),
      {
        does: 'list what stays outside Flui',
        run: (s) => this.outside.list(s),
      },
    ];
  }

  /**
   * Nothing goes before the last backup somebody wanted is in its storage. One
   * that cannot be made leaves the removal blocked with its reason, whatever
   * else there is to wait for.
   */
  private async waitsForLastBackup(
    held: HeldInstance,
    scope: RemovalScope,
  ): Promise<boolean> {
    const { instance } = scope;
    let waits: FinalBackupWait | null;
    try {
      waits = await this.finalBackup.advance(scope, held);
    } catch (error) {
      const why = plainly(
        this.logger,
        `Removal of ${instance.id} not begun: its last backup`,
        error,
      );
      waits = {
        reason: `Flui could not make the last backup of its data yet, and keeps trying. ${why}`,
        // Nobody would look at one that only goes on.
        blocked: Date.now() - instance.cleaningSince.getTime() > TRY_ENDS_MS,
      };
    }
    if (!waits) return !(await this.instances.keep(held, HOLD_MS));
    const facts = {
      lastError: waits.blocked
        ? `${waits.reason} ${LAST_BACKUP_CHOICES}`
        : waits.reason,
      remains: sinceFirstSeen(
        instance.remains,
        [
          {
            kind: LAST_BACKUP,
            name: instance.code,
            reason: waits.reason,
          },
        ],
        new Date(),
      ),
    };
    const { REMOVING, REMOVAL_BLOCKED } = StackInstanceState;
    if (waits.blocked && instance.state === REMOVING) {
      await this.instances.move(held, REMOVAL_BLOCKED, facts);
    } else if (!waits.blocked && instance.state === REMOVAL_BLOCKED) {
      await this.instances.move(held, REMOVING, facts);
    } else {
      await this.instances.note(held, facts);
    }
    return true;
  }

  /** Written as soon as it is known: what comes later may take away how it was found. */
  private async write(
    held: HeldInstance,
    scope: RemovalScope,
    left: Remain[],
  ): Promise<boolean> {
    scope.instance.remains = sinceFirstSeen(
      scope.instance.remains,
      [...scope.instance.remains, ...left],
      new Date(),
    );
    return this.instances.note(held, {
      lastError: null,
      remains: scope.instance.remains,
    });
  }

  private async conclude(
    held: HeldInstance,
    { instance, cluster, clusterGone }: RemovalScope,
    left: Remain[],
  ): Promise<void> {
    const now = new Date();
    const remains = sinceFirstSeen(instance.remains, left, now);
    const holds = holding(remains);
    if (holds.length) {
      const lastError = `Still there: ${holds.map((r) => `${r.kind} "${r.name}"`).join(', ')}.`;
      if (
        instance.state === StackInstanceState.REMOVING &&
        isStuck(remains, now)
      ) {
        await this.instances.move(held, StackInstanceState.REMOVAL_BLOCKED, {
          lastError,
          remains,
        });
        return;
      }
      await this.instances.note(held, { lastError, remains });
      return;
    }
    const facts = {
      lastError: clusterGone
        ? `${cluster.name} no longer exists for Flui, so nobody could check what was on it.`
        : null,
      remains,
    };
    if (instance.state === StackInstanceState.REMOVAL_BLOCKED) {
      await this.instances.move(held, StackInstanceState.REMOVING, facts);
    }
    if (await this.instances.move(held, StackInstanceState.REMOVED, facts)) {
      this.logger.log(`Temporary instance ${instance.id} removed`);
    }
  }

  private async scopeOf({ id }: HeldInstance): Promise<RemovalScope | null> {
    const instance = await this.instances.findById(id);
    if (!instance || !leavesNow(instance.state)) return null;
    const where = { stackInstanceId: id };
    const [cluster, applications, installs] = await Promise.all([
      this.clusters.findOne({
        where: { id: instance.clusterId },
        relations: { nodes: true },
      }),
      this.applications.find({ where }),
      this.installs.find({ where }),
    ]);
    // The row of a cluster stays for as long as an instance names it.
    if (!cluster) throw new Error(`Cluster ${instance.clusterId} not found`);
    const recorded = { applications, installs };
    const doubts = await this.ownership.doubts(instance, recorded);
    return {
      instance,
      cluster,
      clusterGone: isGone(cluster),
      applications: applications.filter((app) => !doubts.has(app.id)),
      installs: installs.filter((install) => !doubts.has(install.id)),
      recorded,
    };
  }

  private async outcome(id: string): Promise<RemovalOutcome> {
    const instance = await this.instances.findById(id);
    if (!instance) throw instanceNotFound();
    return { state: instance.state, again: leavesNow(instance.state) };
  }
}
