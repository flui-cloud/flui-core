import { randomUUID } from 'node:crypto';
import { Injectable, NotFoundException } from '@nestjs/common';
import type { ApplicationEntity } from '../../../applications/entities/application.entity';
import type { BackupJobEntity } from '../../../backups/entities/backup-job.entity';
import type { BackupPolicyEntity } from '../../../backups/entities/backup-policy.entity';
import { BackupEngineClass } from '../../../backups/enums/backup-engine-class.enum';
import { BackupJobStatus } from '../../../backups/enums/backup-job.enum';
import { DestinationRole } from '../../../backups/enums/destination-role.enum';
import { BackupPolicyStatus } from '../../../backups/enums/backup-policy-status.enum';
import { BackupJobsService } from '../../../backups/services/backup-jobs.service';
import { BackupPoliciesService } from '../../../backups/services/backup-policies.service';
import { CannotGoOnError } from '../../executor/executor-errors';
import { type DataWork, named } from '../data-work';
import type { FreshBackup } from '../instance-data.core';
import { RestoredDataService } from '../restored/restored-data.service';
import { AskingPersonService } from './asking-person.service';
import type { NoNewBackup } from './real-data.core';

const HOUR_MS = 3_600_000;
const GOING = new Set([
  BackupJobStatus.PENDING,
  BackupJobStatus.RUNNING,
  BackupJobStatus.UPLOADING,
  BackupJobStatus.REPLICATING,
]);
const TAKEN = new Set([
  BackupJobStatus.COMPLETED,
  BackupJobStatus.PARTIALLY_COMPLETED,
]);

const NOT_PROTECTED: NoNewBackup = {
  code: 'not_protected',
  reason:
    'Nothing backs this database up now, so no new backup of it can be taken. Turn its backups on first, on its page or with `flui backup enable database`, then ask again.',
};
const NO_DESTINATION: NoNewBackup = {
  code: 'no_destination',
  reason:
    'The backups of this database have no storage to go to, so no new one can be taken. Choose one for them first, then ask again.',
};

/** The database of the original a new backup is asked of. */
export interface Backed {
  label: string;
  source: ApplicationEntity;
}

/** A backup of the original that is taken for one copy, and stays among its others. */
@Injectable()
export class FreshBackupsService {
  constructor(
    private readonly policies: BackupPoliciesService,
    private readonly jobs: BackupJobsService,
    private readonly person: AskingPersonService,
    private readonly restored: RestoredDataService,
  ) {}

  /** What takes its backups, and the storage they go to. */
  async planOf(
    source: ApplicationEntity,
    label: string,
  ): Promise<{ policy: BackupPolicyEntity; destinationId: string }> {
    const { policy, whyNot } = await this.policyOf(source);
    if (!policy) throw new CannotGoOnError(whyNot.reason, label);
    const { destinationId } = this.policies.primaryDestinationOf(policy);
    return { policy, destinationId };
  }

  /** Why none can be taken; null when nothing is known against it. */
  async whyNot(source: ApplicationEntity): Promise<NoNewBackup | null> {
    return (await this.policyOf(source)).whyNot ?? null;
  }

  private async policyOf(
    source: ApplicationEntity,
  ): Promise<{ policy?: BackupPolicyEntity; whyNot?: NoNewBackup }> {
    const all = await this.policies.listByCluster(source.clusterId);
    const active = all.filter(
      (p) =>
        p.engineClass === BackupEngineClass.DATABASE &&
        p.enabled &&
        p.status === BackupPolicyStatus.ACTIVE &&
        p.scopeSelector?.applicationIds?.includes(source.id),
    );
    const policy = active.find((p) =>
      p.destinations?.some((d) => d.role === DestinationRole.PRIMARY),
    );
    if (policy) return { policy };
    return { whyNot: active.length ? NO_DESTINATION : NOT_PROTECTED };
  }

  /** Starts one of each, or looks at it. Null once all are in their storage, otherwise what is waited for. */
  async take(w: DataWork, wanted: Backed[]): Promise<string | null> {
    const { data, instance } = w;
    const { generation } = instance.realData;
    if (data.fresh?.generation !== generation) {
      data.fresh = { generation, of: unloaded(data.fresh?.of) };
    }
    const { of } = data.fresh;
    const waiting: string[] = [];
    for (const backed of wanted) {
      const { label } = backed;
      if (of[label]?.chosen) continue;
      try {
        if (of[label]?.givenUp) await this.takeUpAgain(w, label);
        if (!(await this.isTaken(w, backed))) waiting.push(label);
      } catch (error) {
        if (!(error instanceof CannotGoOnError)) throw error;
        // The next attempt takes another one instead of failing on this for ever.
        if (!of[label]?.givenUp) delete of[label];
        await w.save();
        throw error;
      }
    }
    return waiting.length ? `a new backup of ${named(waiting)}` : null;
  }

  /**
   * One that was not waited for is used only if it began after its data was
   * asked for: what was written since an older one would be missing from what
   * is called new. One still in the queue has yet to begin.
   */
  private async takeUpAgain(w: DataWork, label: string): Promise<void> {
    const { of } = w.data.fresh;
    const { id, jobId, again } = of[label];
    const job = await this.jobs.findById(jobId).catch((error) => {
      if (error instanceof NotFoundException) return null;
      throw error;
    });
    const isSince = job?.startedAt >= new Date(w.instance.realData.at);
    const isGoing =
      job?.status === BackupJobStatus.PENDING ||
      (GOING.has(job?.status) && isSince);
    // One that is stuck is waited for once more, and then another takes its place.
    if (
      (isGoing && !again) ||
      (TAKEN.has(job?.status) && isSince && job.artifact)
    ) {
      of[label] = { id, jobId, since: new Date().toISOString(), again: true };
    } else {
      delete of[label];
    }
    await w.save();
  }

  private async isTaken(w: DataWork, backed: Backed): Promise<boolean> {
    const { label, source } = backed;
    const { of } = w.data.fresh;
    if (!of[label]) {
      of[label] = { id: randomUUID(), since: new Date().toISOString() };
      await w.save();
    }
    const fresh = of[label];
    const job = await this.jobOf(w, backed, fresh);
    if (GOING.has(job.status)) {
      const late = whyLate(job, fresh);
      if (!late) return false;
      fresh.givenUp = true;
      throw new CannotGoOnError(late, label);
    }
    const { artifact } = await this.jobs.findById(job.id);
    if (!TAKEN.has(job.status) || !artifact) {
      throw new CannotGoOnError(
        `The new backup of the original could not be taken. Look at its backups to see why, then ask again.`,
        label,
      );
    }
    fresh.chosen = await this.restored.choose(
      source,
      { artifactId: artifact.id },
      { asked: w.instance.realData, to: w.instance },
    );
    await w.save();
    return true;
  }

  /** The one that was started for this, found again by what is written on it when Flui stopped right after. */
  private async jobOf(
    w: DataWork,
    { label, source }: Backed,
    fresh: FreshBackup,
  ): Promise<BackupJobEntity> {
    if (fresh.jobId) {
      try {
        return await this.jobs.findById(fresh.jobId);
      } catch (error) {
        if (!(error instanceof NotFoundException)) throw error;
        throw new CannotGoOnError(
          `The new backup of the original is no longer there. Ask again to take another one.`,
          label,
        );
      }
    }
    const { policy } = await this.planOf(source, label);
    const known = await this.jobs.listByPolicy(policy.id);
    let job = known.find((j) => j.triggerContext?.takenFor === fresh.id);
    if (!job) {
      await this.person.assertMayBackUp(w.instance.realData, source);
      await w.work.assertCurrent();
      job = await this.jobs.createOnDemand(policy.userId, {
        policyId: policy.id,
        metadata: { takenFor: fresh.id, applicationId: source.id },
      });
    }
    fresh.jobId = job.id;
    await w.save();
    return job;
  }
}

/** Those that were started for this copy and never got into it. */
const unloaded = (
  of: Record<string, FreshBackup> = {},
): Record<string, FreshBackup> =>
  Object.fromEntries(
    Object.entries(of)
      .filter(([, f]) => f.jobId && !f.chosen)
      .map(([label, f]) => [label, { ...f, givenUp: true as const }]),
  );

/** Nothing is lost by waiting, but one that never moves would be waited for without end. */
function whyLate(
  { status }: BackupJobEntity,
  { since }: FreshBackup,
): string | null {
  const hours = status === BackupJobStatus.PENDING ? 1 : 6;
  if (Date.now() - Date.parse(since) < hours * HOUR_MS) return null;
  return `The new backup of the original ${status === BackupJobStatus.PENDING ? 'did not start within an hour' : `was not over after ${hours} hours`}. Look at its backups, then ask again.`;
}
