import { randomUUID } from 'node:crypto';
import { ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { BackupDestinationRepository } from '../../backups/repositories/backup-destination.repository';
import {
  DumpTarget,
  dumpTargetOf,
} from '../../backups/services/dump-target.util';
import {
  LastBackup,
  LastBackupsService,
} from '../../backups/services/last-backups.service';
import {
  DumpContents,
  dumpContentsFrom,
} from '../../backups/services/logical-dump-postgres.util';
import { DATA_JOB_LABEL } from '../../infrastructure/egress/egress-policy.core';
import { KubernetesService } from '../../infrastructure/shared/services/kubernetes.service';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import { buildCopyWayIn, newCopySpace } from '../core/instance-space.manifest';
import {
  carriesKeyOfOriginal,
  holdsOrAwaitsPeople,
} from '../core/real-data-held.core';
import type { InstanceData } from '../data/instance-data.core';
import { InstanceJobsService, statusOf } from '../data/instance-jobs.service';
import { AskingPersonService } from '../data/real/asking-person.service';
import { assertSpaceOf, removeCopy } from '../data/real/copy-traces';
import { saidIn } from '../data/real/engines/engine-copy';
import { volumeBytesOf } from '../data/real/real-data.core';
import { signInTo, valuesOf } from '../data/real/sign-in.core';
import { ArchiveWayService } from '../data/restored/archive-way.service';
import { giveToJob, makeCopySpace } from '../data/restored/copy-space';
import { jobName } from '../data/step-job.core';
import { engineOf, familyOf } from '../data/step-scripts.core';
import type { StackInstanceEntity } from '../entities/stack-instance.entity';
import { CannotGoOnError } from '../executor/executor-errors';
import type {
  FinalBackupPort,
  FinalBackupWait,
  RemovalScope,
} from '../removal/removal-scope';
import {
  HeldInstance,
  StackInstancesRepository,
} from '../repositories/stack-instances.repository';
import {
  LastBackupOf,
  LastBackupRun,
  LastBackupTry,
  LastBackupWanted,
  LastBackupWork,
  TRIES,
  TRY_ENDS_MS,
  isWantedBackup,
  mostBytesOf,
  newRun,
  nextTry,
  workFor,
} from './last-backup.core';
import {
  LastBackupJob,
  lastBackupObjects,
  whyNotStored,
} from './last-backup-job.core';
import { backupOf, installedImage } from './last-backup-of.core';

/** What one pass works on. */
interface Pass {
  instance: StackInstanceEntity;
  kubeconfig: string;
  asked: LastBackupWanted;
  work: LastBackupWork;
  save: () => Promise<void>;
}

/** Another try would end the same way. */
class Final extends CannotGoOnError {}

const going = (reason: string): FinalBackupWait => ({ reason, blocked: false });

/**
 * Stores the databases of an instance somebody wanted a last backup of, before
 * anything of it is removed. Each call is one short pass over what is recorded:
 * whatever it is about to make is written down first, so one that was cut short
 * is followed by another that finds it.
 */
@Injectable()
export class LastBackupWorkService implements FinalBackupPort {
  private readonly logger = new Logger(LastBackupWorkService.name);

  constructor(
    private readonly instances: StackInstancesRepository,
    @InjectRepository(ApplicationEntity)
    private readonly applications: Repository<ApplicationEntity>,
    private readonly backups: LastBackupsService,
    private readonly destinations: BackupDestinationRepository,
    private readonly jobs: InstanceJobsService,
    private readonly people: AskingPersonService,
    private readonly archives: ArchiveWayService,
    private readonly k8s: KubernetesService,
    private readonly encryption: EncryptionService,
  ) {}

  async advance(
    { instance, cluster, clusterGone }: RemovalScope,
    held: HeldInstance,
  ): Promise<FinalBackupWait | null> {
    const asked = instance.dataWanted?.lastBackup;
    if (!asked) return null;
    const data = (await this.instances.dataOf(instance.id)) ?? null;
    const before = data?.lastBackup;
    if (before?.over) return null;
    await this.findStored(before);
    const work = isWantedBackup(asked)
      ? workFor(asked, before)
      : { ...(before ?? { of: {} }), asked: asked.at };
    const save = async () => {
      const next = { ...data, lastBackup: work } as InstanceData;
      if (await this.instances.writeData(held, next)) return;
      throw new Error('Something else is wanted of it now.');
    };
    if (clusterGone) {
      await this.dropUnfinished(work);
      return this.over(work, save);
    }
    if (!isWantedBackup(asked) && !before) return null;
    const pass: Pass = {
      instance,
      asked: asked as LastBackupWanted,
      work,
      save,
      kubeconfig: this.encryption.decrypt(cluster.kubeconfigEncrypted),
    };
    if (!isWantedBackup(asked)) {
      for (const { now } of Object.values(work.of)) {
        if (now && !(await this.cleared(pass, now))) {
          return going('What was being stored of it is being stopped.');
        }
      }
      await this.dropUnfinished(work);
      return this.over(work, save);
    }
    if (asked.cannot) return { reason: asked.cannot, blocked: true };
    if (work.gaveUp) return { reason: work.gaveUp, blocked: true };
    for (const of of asked.of) {
      const waits = await this.store(pass, of);
      if (waits) return waits;
    }
    return this.over(work, save);
  }

  /** One that was closed right before Flui stopped, or before something else was asked: nothing here says so yet. */
  private async findStored(work: LastBackupWork | undefined): Promise<void> {
    for (const run of Object.values(work?.of ?? {})) {
      if (run.bytes === undefined) {
        Object.assign(run, await this.backups.storedOf(run.id));
      }
      // A newer request remembers only one of them.
      if (run.bytes !== undefined) await this.dropEarlier(run);
    }
  }

  private async over(
    work: LastBackupWork,
    save: () => Promise<void>,
  ): Promise<null> {
    work.over = true;
    await save();
    return null;
  }

  private async dropUnfinished({ of }: LastBackupWork): Promise<void> {
    for (const run of Object.values(of)) {
      if (run.bytes === undefined) await this.backups.drop(run);
      else await this.dropEarlier(run);
    }
  }

  /** Only once there is a newer one. */
  private async dropEarlier(run: LastBackupRun): Promise<boolean> {
    if (!run.earlier) return false;
    await this.backups.drop(run.earlier, { evenIfStored: true });
    delete run.earlier;
    return true;
  }

  /** Null once the storage has it and nothing of the try is left. */
  private async store(
    pass: Pass,
    of: LastBackupOf,
  ): Promise<FinalBackupWait | null> {
    const { work, save, instance } = pass;
    const run: LastBackupRun = (work.of[of.applicationId] ??= newRun());
    const app = await this.applications.findOne({
      where: { id: of.applicationId, stackInstanceId: instance.id },
    });
    const has = app ? this.valuesOf(app) : new Map<string, string>();
    const backup = backupOf(pass.asked, instance, app, has, of, run);
    if (run.now && (run.failed || run.bytes !== undefined)) {
      if (!(await this.cleared(pass, run.now))) {
        return going(`What stored "${of.name}" is being cleared away.`);
      }
      if (run.bytes === undefined) await this.backups.fail(backup, run.failed);
      delete run.now;
      await save();
    }
    if (run.bytes !== undefined) {
      if (await this.dropEarlier(run)) await save();
      return null;
    }
    if (run.failed) return this.afterFailure(pass, of, run);
    if (!run.now) {
      run.tries += 1;
      run.now = {
        id: randomUUID(),
        place: newCopySpace(),
        since: new Date().toISOString(),
      };
    }
    try {
      const stored = await this.follow(pass, of, app, backup, run.now);
      if (!stored) {
        return going(`The last backup of "${of.name}" is being made.`);
      }
      // Before it is written down here: whatever happens next, it can be found.
      await this.backups.close(backup, stored.bytes, stored.contents);
      Object.assign(run, stored);
    } catch (error) {
      const failed = whyItFailed(error);
      if (!failed) throw error;
      this.logger.warn(
        `Last backup of ${of.name} in instance ${instance.id}, try ${run.tries}: ${(error as Error).message}`,
      );
      Object.assign(run, failed);
    }
    await save();
    return this.store(pass, of);
  }

  private async afterFailure(
    { work, save }: Pass,
    { name }: LastBackupOf,
    run: LastBackupRun,
  ): Promise<FinalBackupWait | null> {
    if (run.final || run.tries >= TRIES) {
      const tried = run.tries > 1 ? ` after ${run.tries} tries` : '';
      work.gaveUp = `The last backup of "${name}" could not be made${tried}. ${run.failed}`;
      await save();
      return { reason: work.gaveUp, blocked: true };
    }
    run.notBefore ??= nextTry(run.tries, new Date());
    if (Date.parse(run.notBefore) > Date.now()) {
      await save();
      return going(
        `The last backup of "${name}" could not be made yet, and is tried again. ${run.failed}`,
      );
    }
    delete run.failed;
    delete run.notBefore;
    await save();
    return going(`The last backup of "${name}" is being made.`);
  }

  /** The first call of a try starts its job, the others look at it. Null while it goes on. */
  private async follow(
    pass: Pass,
    of: LastBackupOf,
    app: ApplicationEntity | null,
    backup: LastBackup,
    now: LastBackupTry,
  ): Promise<Pick<LastBackupRun, 'bytes' | 'contents'> | null> {
    const { kubeconfig, instance } = pass;
    if (!app || app.deletedAt) {
      throw new Final('The database is no longer in the instance.');
    }
    const from = this.signIn(app, instance.namespace);
    const state = await this.jobs.stateOf(
      kubeconfig,
      now.place,
      { id: now.id, kind: 'copy' },
      [from.password],
      { mustAnswer: true },
    );
    const late = Date.now() - Date.parse(now.since) > TRY_ENDS_MS;
    if (state.is === 'missing' || state.is === 'going') {
      if (late) throw new CannotGoOnError('It was not over in time.');
      if (state.is === 'missing' || !(await this.hasKeys(kubeconfig, now))) {
        await this.start(pass, of, app, backup, now);
      }
      return null;
    }
    const dump = await this.logOf(kubeconfig, now);
    if (state.is === 'failed') {
      const { reason, final } = whyNotStored(dump, state.raw, state.reason);
      throw final ? new Final(reason) : new CannotGoOnError(reason);
    }
    const bytes = Number(saidIn(state.raw, 'BYTES'));
    // eslint-disable-next-line sonarjs/no-inverted-boolean-check -- also true of what is not a number
    if (saidIn(state.raw, 'DONE') !== 'yes' || !(bytes > 0)) {
      throw new CannotGoOnError('What stored it did not say that it did.');
    }
    try {
      if (!(await this.backups.isStored(backup))) {
        throw new CannotGoOnError('The backup is not in its storage.');
      }
    } catch (error) {
      if (error instanceof CannotGoOnError || !late) throw error;
      throw new CannotGoOnError(
        'The storage did not say whether the backup is there.',
      );
    }
    return { bytes, contents: contentsIn(dump, app) };
  }

  private async start(
    { kubeconfig, instance, asked, save }: Pass,
    of: LastBackupOf,
    app: ApplicationEntity,
    backup: LastBackup,
    now: LastBackupTry,
  ): Promise<void> {
    const data = await this.instances.dataOf(instance.id);
    if (holdsOrAwaitsPeople(instance.realData, data)) {
      throw new Final(
        'It holds data of the original that is not anonymized, which must not outlive it.',
      );
    }
    if (carriesKeyOfOriginal(instance) !== false) {
      throw new Final(
        'It was given a key of the original, or Flui cannot tell that it was not, and that must not outlive it.',
      );
    }
    const original = await this.applications.findOne({
      where: { id: of.sourceId, deletedAt: IsNull() },
    });
    const image = original && installedImage(original);
    if (!image) {
      throw new Final('The database it was made after is no longer there.');
    }
    await this.people.assertMayBackUp(asked, original);
    const destination = await this.destinations.findById(of.destinationId);
    if (!destination) {
      throw new Final('The storage its backup was to go to was removed.');
    }
    const family = familyOf(engineOf(app));
    const target: DumpTarget | null = await dumpTargetOf(
      this.k8s,
      kubeconfig,
      app,
      family,
    );
    if (!target) throw new CannotGoOnError('Its database is not running.');
    const from = this.signIn(app, instance.namespace);
    const to = {
      namespace: instance.namespace,
      podLabels: { 'flui-app-id': app.id },
      port: from.port,
    };
    const way = await this.archives.find(kubeconfig, destination);
    // Written before anything may be in the storage, so that nothing there is unknown.
    await save();
    await this.backups.open(backup);
    const wanted: LastBackupJob = {
      run: now.id,
      namespace: now.place,
      family,
      image,
      from,
      mostBytes: mostBytesOf(volumeBytesOf(app.volumes)),
      writer: await this.backups.writer(backup),
      imagePullSecrets: target.imagePullSecrets,
      tolerations: target.tolerations,
    };
    const { secret, job } = lastBackupObjects(wanted);
    await save();
    await makeCopySpace(this.k8s, kubeconfig, {
      namespace: now.place,
      run: now.id,
      to,
      way,
      pullsWith: target.imagePullSecrets as Array<{ name: string }>,
      pods: 'restricted',
    });
    await this.k8s.applyManifest(
      kubeconfig,
      buildCopyWayIn(to.namespace, { ...to, run: now.id, from: now.place }),
    );
    try {
      await this.k8s.createObject(kubeconfig, job);
    } catch (error) {
      if (statusOf(error) !== 409) throw error;
    }
    await assertSpaceOf(this.k8s, kubeconfig, now.place, now.id);
    await giveToJob(this.k8s, kubeconfig, {
      run: now.id,
      namespace: now.place,
      secret,
    });
  }

  /** The job waits for them when Flui stopped between the two. */
  private async hasKeys(
    kubeconfig: string,
    { id, place }: LastBackupTry,
  ): Promise<boolean> {
    return !!(await this.k8s.getResource(
      kubeconfig,
      'Secret',
      jobName({ id, kind: 'copy' }),
      place,
    ));
  }

  /** The keys, the way in and all that was made for it. True once its last pod is gone. */
  private cleared(
    { kubeconfig, instance }: Pass,
    { id, place }: LastBackupTry,
  ): Promise<boolean> {
    return removeCopy(this.k8s, kubeconfig, {
      id,
      from: place,
      to: instance.namespace,
    });
  }

  private signIn(app: ApplicationEntity, namespace: string) {
    const family = familyOf(engineOf(app));
    const from = signInTo(app, this.valuesOf(app), namespace, family);
    if (from) return from;
    throw new Final('Flui does not know how to sign in to it.');
  }

  private valuesOf(app: ApplicationEntity): Map<string, string> {
    return valuesOf(app, (sealed) => this.encryption.decrypt(sealed));
  }

  /** For why it ended and what it holds: it is never shown as it is. */
  private async logOf(
    kubeconfig: string,
    { id, place }: LastBackupTry,
  ): Promise<string> {
    const [pod] = await this.k8s.listPodsByLabel(
      kubeconfig,
      place,
      `${DATA_JOB_LABEL}=${id}`,
    );
    if (!pod?.metadata?.name) return '';
    return this.k8s
      .getPodLogs(kubeconfig, pod.metadata.name, place, 'dump', 200)
      .catch(() => '');
  }
}

/** Null for one that says nothing about the backup: the cluster did not answer, and the same try goes on. */
function whyItFailed(
  error: unknown,
): Pick<LastBackupRun, 'failed' | 'final'> | null {
  if (error instanceof Final) return { failed: error.message, final: true };
  if (error instanceof CannotGoOnError) return { failed: error.message };
  if (error instanceof ForbiddenException) {
    return {
      failed: `Whoever it is made for may not have the original backed up any more. ${error.message}`,
      final: true,
    };
  }
  return null;
}

const NAME_BYTES = 63;

/** As the database told it, which may say anything: no more than it can be. */
function contentsIn(
  log: string,
  app: ApplicationEntity,
): DumpContents | undefined {
  const said = dumpContentsFrom(log);
  if (!said) return undefined;
  const { database, tables, bytes } = said;
  return {
    database: database.slice(0, NAME_BYTES),
    tables,
    ...(bytes >= 0
      ? { bytes: Math.min(bytes, mostBytesOf(volumeBytesOf(app.volumes))) }
      : {}),
  };
}
