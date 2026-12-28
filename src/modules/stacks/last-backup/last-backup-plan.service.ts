import { HttpException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Repository } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ApplicationAccessService } from '../../applications/services/application-access.service';
import { ownerUserIdFor } from '../../applications/utils/application-owner.util';
import type { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import type { BackupDestinationEntity } from '../../backups/entities/backup-destination.entity';
import { BackupDestinationRepository } from '../../backups/repositories/backup-destination.repository';
import { dumpTargetOf } from '../../backups/services/dump-target.util';
import {
  LAST_BACKUP_DAYS,
  lastBackupEnd,
} from '../../backups/utils/last-backup.util';
import { isBehindFerretDb } from '../../backups/utils/restore-entry.util';
import { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import { isGone } from '../../infrastructure/clusters/utils/cluster-lifecycle.util';
import { KubernetesService } from '../../infrastructure/shared/services/kubernetes.service';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import {
  carriesKeyOfOriginal,
  holdsOrAwaitsPeople,
} from '../core/real-data-held.core';
import {
  StackInstanceState as S,
  isWanted,
} from '../core/stack-instance-state.core';
import { StackSnapshot, snapshotFrom } from '../core/stack-snapshot.core';
import { InstanceData, isAtWork, isHalfGone } from '../data/instance-data.core';
import {
  AskingPersonService,
  TAKES_BACKUPS,
} from '../data/real/asking-person.service';
import { FreshBackupsService } from '../data/real/fresh-backups.service';
import { signInTo, valuesOf } from '../data/real/sign-in.core';
import { ArchiveWayService } from '../data/restored/archive-way.service';
import { engineOf, familyOf, isStore } from '../data/step-scripts.core';
import type { StackInstanceEntity } from '../entities/stack-instance.entity';
import { CannotGoOnError } from '../executor/executor-errors';
import { nameOf } from '../removal/removal-scope';
import { StackInstancesRepository } from '../repositories/stack-instances.repository';
import { LastBackupOf, isLastBackupDue } from './last-backup.core';
import { installedImage } from './last-backup-of.core';

/** In whose name: with their own sign-in now, or as Flui finds them later. */
export interface LastBackupFor {
  by: string;
  keyId?: string;
  user?: AuthenticatedUser;
  /** They asked for this one by name, and are not there now. */
  asked?: true;
}

/** `unwanted`: there is nothing it could keep, or nothing that may be kept. */
export type WhyNot = {
  kind: 'unwanted' | 'asleep' | 'busy' | 'other';
  reason: string;
};

export interface LastBackupPlan {
  of: LastBackupOf[];
  /** The name of the stack it was made from. */
  stack: string | null;
  whyNot: WhyNot | null;
  notKept: string[];
  keptUntil: Date;
}

/** It may be otherwise in a moment. */
class NotNow extends CannotGoOnError {}

const unwanted = (reason: string): WhyNot => ({ kind: 'unwanted', reason });
const other = (reason: string): WhyNot => ({ kind: 'other', reason });

const OF_FORK =
  'This instance runs code of another repository, so what is in its databases is never kept.';
const OF_PEOPLE =
  'This instance holds data of the original that is not anonymized, or a key of the original. A backup would outlive the instance, so none is made.';
const MAY_HAVE_KEY =
  'This instance was made before Flui wrote down whether one is given a key of the original, so it cannot tell. A backup would outlive the instance, so none is made.';
const HALF_GONE =
  'The data of this instance was being replaced when it stopped, so some of it may be gone already. Try the instance again first, or remove it without a last backup.';
const NEVER_READY =
  'This instance never became ready, so there is nothing in its databases to keep.';
const NO_DATABASE =
  'This instance has no PostgreSQL or MariaDB database Flui can back up by itself.';

/** What keeps it from having one awake too: nobody is told to wake it for that. */
function whyUnsure(
  hasKey: boolean | null,
  data: InstanceData | null,
): WhyNot | null {
  if (hasKey === null) return other(MAY_HAVE_KEY);
  return isHalfGone(data) ? other(HALF_GONE) : null;
}

/** Which databases of an instance a last backup would hold, and where it would go. Read before anybody confirms. */
@Injectable()
export class LastBackupPlanService {
  constructor(
    private readonly instances: StackInstancesRepository,
    @InjectRepository(ApplicationEntity)
    private readonly applications: Repository<ApplicationEntity>,
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
    private readonly access: ApplicationAccessService,
    private readonly people: AskingPersonService,
    private readonly fresh: FreshBackupsService,
    private readonly destinations: BackupDestinationRepository,
    private readonly archives: ArchiveWayService,
    private readonly k8s: KubernetesService,
    private readonly encryption: EncryptionService,
  ) {}

  async plan(
    instance: StackInstanceEntity,
    whose: LastBackupFor,
  ): Promise<LastBackupPlan> {
    const members = await this.applications.find({
      where: { stackInstanceId: instance.id, deletedAt: IsNull() },
      order: { createdAt: 'ASC' },
    });
    const databases = members.filter(isKept);
    const snapshot = await this.snapshotOf(instance);
    const plan = {
      of: [] as LastBackupOf[],
      stack: snapshot?.source.name ?? null,
      notKept: notKeptOf(members, databases),
      keptUntil: lastBackupEnd(new Date()),
    };
    const data = await this.instances.dataOf(instance.id);
    const early = this.refusedAsItIs(instance, data, members, databases);
    const isAsleep = early?.kind === 'asleep';
    if (early && !isAsleep) return { ...plan, whyNot: early };
    try {
      const of = await this.placesOf(instance, snapshot, databases, whose);
      return { ...plan, of, whyNot: early };
    } catch (error) {
      if (
        error instanceof CannotGoOnError ||
        (error instanceof HttpException && error.getStatus() < 500)
      ) {
        const kind = error instanceof NotNow ? 'busy' : 'other';
        return { ...plan, whyNot: { kind, reason: error.message } };
      }
      throw error;
    }
  }

  /** Why the databases of this stack could not be backed up from an instance; null when nothing is known against it. */
  async whyNotOf(
    stackId: string,
    whose: LastBackupFor,
  ): Promise<string | null> {
    const originals = (
      await this.applications.find({
        where: { stackId, stackInstanceId: IsNull(), deletedAt: IsNull() },
        order: { createdAt: 'ASC' },
      })
    ).filter(isKept);
    if (!originals.length) {
      return 'This stack has no PostgreSQL or MariaDB database Flui can back up by itself.';
    }
    try {
      for (const original of originals) {
        await this.storageOf(original, whose, nameOf(original));
      }
      return null;
    } catch (error) {
      if (error instanceof CannotGoOnError) return error.message;
      throw error;
    }
  }

  /** From what Flui has on record, in the order it matters: what may never be kept comes first. */
  private refusedAsItIs(
    instance: StackInstanceEntity,
    data: InstanceData | null,
    members: ApplicationEntity[],
    databases: ApplicationEntity[],
  ): WhyNot | null {
    const { state, origin, realData } = instance;
    if (origin?.pullRequest?.fork) return unwanted(OF_FORK);
    const hasKey = carriesKeyOfOriginal(instance);
    if (hasKey || holdsOrAwaitsPeople(realData, data)) {
      return unwanted(OF_PEOPLE);
    }
    if (!isWanted(state) && !isLastBackupDue(instance, data)) {
      return other(
        'This instance is being removed already, and some of it may be gone.',
      );
    }
    if (!databases.length) return unwanted(NO_DATABASE);
    const unsure = whyUnsure(hasKey, data);
    if (instance.asleep) {
      return (
        unsure ?? {
          kind: 'asleep',
          reason:
            state === S.ASLEEP
              ? 'This instance is asleep, so its databases do not run. Wake it first, then ask again, or remove it without a last backup.'
              : 'This instance is waking up. Ask again once it is ready.',
        }
      );
    }
    if (data?.neverReady || (!data && state !== S.READY)) {
      return unwanted(NEVER_READY);
    }
    if (unsure) return unsure;
    const isBusy =
      state === S.REQUESTED ||
      state === S.PREPARING ||
      (state === S.READY &&
        !!data &&
        members.some((a) => isAtWork(data, a.id)));
    return isBusy
      ? {
          kind: 'busy',
          reason:
            'Something is being done to this instance. Ask again once it is ready or has stopped.',
        }
      : null;
  }

  private async placesOf(
    instance: StackInstanceEntity,
    snapshot: StackSnapshot | null,
    databases: ApplicationEntity[],
    whose: LastBackupFor,
  ): Promise<LastBackupOf[]> {
    const cluster = await this.clusters.findOne({
      where: { id: instance.clusterId },
    });
    if (!cluster?.kubeconfigEncrypted || isGone(cluster)) {
      throw new CannotGoOnError(
        'The cluster this instance is on no longer exists for Flui.',
      );
    }
    const kubeconfig = this.encryption.decrypt(cluster.kubeconfigEncrypted);
    const originals = await this.originalsOf(snapshot, databases);
    const found: LastBackupOf[] = [];
    for (const app of databases) {
      const name = nameOf(app);
      const original = originals.get(app.id);
      if (!original || !installedImage(original)) {
        throw new CannotGoOnError(
          `"${name}" was made after no database that is still in the stack, so there is no storage its backup could go to.`,
        );
      }
      const destination = await this.storageOf(original, whose, name);
      const family = familyOf(engineOf(app));
      const has = valuesOf(app, (sealed) => this.encryption.decrypt(sealed));
      if (!signInTo(app, has, instance.namespace, family)) {
        throw new CannotGoOnError(
          `Flui does not know how to sign in to "${name}".`,
        );
      }
      if (!instance.asleep) await this.assertRuns(kubeconfig, app, name);
      await this.archives.find(kubeconfig, destination).catch((error) => {
        if (!(error instanceof CannotGoOnError)) throw error;
        throw new NotNow(
          `The storage "${destination.name}" answers only inside the cluster, or cannot be reached now, so the last backup of "${name}" cannot be stored in it.`,
        );
      });
      found.push({
        applicationId: app.id,
        name,
        engine: family.name === 'postgres' ? 'postgres-dump' : 'mariadb-dump',
        sourceId: original.id,
        destinationId: destination.id,
        destination: destination.name,
      });
    }
    return found;
  }

  /** Where the backups of the original go, for whoever may have it backed up. */
  private async storageOf(
    original: ApplicationEntity,
    whose: LastBackupFor,
    name: string,
  ): Promise<BackupDestinationEntity> {
    await this.assertAllowed(original, whose, name);
    const noStorage = await this.fresh.whyNot(original);
    if (noStorage) {
      throw new CannotGoOnError(
        `A last backup goes where the backups of the original go, and "${name}" has none. ${noStorage.reason}`,
      );
    }
    const { destinationId } = await this.fresh.planOf(original, name);
    const destination = await this.destinations.findById(destinationId);
    if (destination) return destination;
    throw new CannotGoOnError(
      `The storage of the backups of "${name}" was removed.`,
    );
  }

  private async assertRuns(
    kubeconfig: string,
    app: ApplicationEntity,
    name: string,
  ): Promise<void> {
    const family = familyOf(engineOf(app));
    const target = await dumpTargetOf(this.k8s, kubeconfig, app, family).catch(
      () => {
        throw new NotNow(
          'The cluster does not answer now, so Flui cannot tell whether the databases run. Ask again.',
        );
      },
    );
    if (target) return;
    throw new CannotGoOnError(
      `"${name}" is not running, so what is in it cannot be read. Start it first, or remove the instance without a last backup.`,
    );
  }

  private async assertAllowed(
    original: ApplicationEntity,
    { user, by, keyId, asked }: LastBackupFor,
    name: string,
  ): Promise<void> {
    const may =
      (!user || (await this.access.can(user, TAKES_BACKUPS, original))) &&
      (await this.people.assertMayBackUp({ by, keyId }, original).then(
        () => true,
        (error) => {
          if (error instanceof HttpException) return false;
          throw error;
        },
      ));
    if (may) return;
    const who = asked
      ? 'Whoever asked for it is'
      : 'Whoever saved the settings of the previews is';
    throw new CannotGoOnError(
      `${user ? 'You are' : who} not allowed to back up "${name}" of the original, which is what a last backup asks for.`,
    );
  }

  private async snapshotOf({
    id,
  }: StackInstanceEntity): Promise<StackSnapshot | null> {
    const { snapshotSealed } = await this.instances.sealedOf(id);
    return snapshotSealed
      ? snapshotFrom(this.encryption.decrypt(snapshotSealed))
      : null;
  }

  /** The database each was made after, by its own id: only one that is still there. */
  private async originalsOf(
    snapshot: StackSnapshot | null,
    databases: ApplicationEntity[],
  ): Promise<Map<string, ApplicationEntity>> {
    const sourceOf = new Map(
      (snapshot?.components ?? []).map(
        (c) => [c.name, c.applicationId] as const,
      ),
    );
    const sources = await this.applications.find({
      where: {
        id: In(databases.flatMap((d) => sourceOf.get(d.componentName) ?? [])),
        deletedAt: IsNull(),
      },
    });
    return new Map(
      databases.flatMap((d) => {
        const source = sources.find(
          (s) => s.id === sourceOf.get(d.componentName),
        );
        return source ? [[d.id, source] as const] : [];
      }),
    );
  }
}

/** As the caller is, for what is done now and looked at again later. */
export const lastBackupFor = (
  user: AuthenticatedUser,
  keyId?: string,
): LastBackupFor => ({
  user,
  by: ownerUserIdFor(user.userId),
  ...(keyId ? { keyId } : {}),
});

function isKept(app: ApplicationEntity): boolean {
  return (
    !!familyOf(engineOf(app)) &&
    isStore(app) &&
    !isBehindFerretDb(installedImage(app))
  );
}

/** What goes with the instance all the same, for whoever is about to confirm. */
function notKeptOf(
  members: ApplicationEntity[],
  databases: ApplicationEntity[],
): string[] {
  const others = members.filter(
    (a) => !databases.includes(a) && (a.volumes?.length || engineOf(a)),
  );
  return [
    ...others.map(
      (a) =>
        `The data of "${nameOf(a)}": only PostgreSQL and MariaDB databases are backed up.`,
    ),
    ...databases.map(
      (d) =>
        `Of "${nameOf(d)}", other databases on the same server and the users beside its main one.`,
    ),
    ...(databases.length
      ? [
          'What is written to a database after its backup has begun.',
          `The backup itself after ${LAST_BACKUP_DAYS} days: it is deleted then, unless you delete it before.`,
        ]
      : []),
  ];
}
