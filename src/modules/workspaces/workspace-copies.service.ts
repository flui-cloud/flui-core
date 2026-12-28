import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, LessThan, Not, Repository } from 'typeorm';
import { KopiaVolumeEngineService } from '../applications/services/kopia-volume-engine.service';
import { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { BackupDestinationEntity } from '../backups/entities/backup-destination.entity';
import { BackupDestinationsService } from '../backups/services/backup-destinations.service';
import { KopiaCliService } from '../backups/services/kopia-cli.service';
import {
  kopiaJobName,
  kopiaRepositoryLabel,
  kopiaSecretName,
} from '../backups/utils/kopia-job.manifest';
import {
  deriveKopiaPassword,
  kopiaLocation,
} from '../backups/utils/kopia-repository.util';
import { DEFAULT_KOPIA_RETENTION } from '../backups/utils/kopia-retention.util';
import { WORKSPACE_LABEL } from '../infrastructure/egress/egress-policy.core';
import { KubernetesService } from '../infrastructure/shared/services/kubernetes.service';
import {
  WorkspaceCopyDto,
  WorkspaceDestinationDto,
} from './dto/workspace-copy.dto';
import { WorkspaceCopyEntity } from './entities/workspace-copy.entity';
import { WorkspaceEntity } from './entities/workspace.entity';
import { refused } from './workspace-lifecycle.service';
import {
  COPY_LABEL,
  FILES_CLAIM,
  WORKSPACE_PRIORITY_CLASS,
} from './workspace-manifests';
import { WorkspaceNewsService } from './workspace-news.service';
import { WorkspaceRuntimeService } from './workspace-runtime.service';
import { WorkspacesService } from './workspaces.service';
import {
  COPY_STATUS,
  CopyTrigger,
  WORKSPACE_CODE,
  WORKSPACE_STATUS,
  copyDue,
} from './workspaces.core';

const BEAT_MS = 30_000;
const SILENT_MS = 4 * 60_000;
const COPIES_SHOWN = 60;
const SNAPSHOT_ID = /^[0-9a-f]{16,64}$/;
/** More than one a day is a person's own, so the last few are kept as well. */
const RETENTION = { ...DEFAULT_KOPIA_RETENTION, keepLatest: 5 };
const NOT_MADE =
  'The backup could not be made. Check that its destination answers and that the Workspace’s server is on.';

/**
 * Backups of a Workspace's files, encrypted, on a destination of the
 * installation. The private volume with the tools and their sign-ins is never
 * part of one. A Job of its own reads the files, so the Workspace is not
 * started for it, and nothing of it is stopped.
 */
@Injectable()
export class WorkspaceCopiesService {
  private readonly logger = new Logger(WorkspaceCopiesService.name);
  private readonly working = new Set<Promise<void>>();

  constructor(
    @InjectRepository(WorkspaceCopyEntity)
    private readonly copies: Repository<WorkspaceCopyEntity>,
    @InjectRepository(WorkspaceEntity)
    private readonly workspaces: Repository<WorkspaceEntity>,
    @InjectRepository(BackupDestinationEntity)
    private readonly places: Repository<BackupDestinationEntity>,
    private readonly own: WorkspacesService,
    private readonly runtime: WorkspaceRuntimeService,
    private readonly destinations: BackupDestinationsService,
    private readonly engine: KopiaVolumeEngineService,
    private readonly kopia: KopiaCliService,
    private readonly kube: KubernetesService,
    private readonly news: WorkspaceNewsService,
  ) {}

  /** By name only: where the storage is and its keys stay with whoever added it. */
  async destinationsFor(
    user: AuthenticatedUser,
  ): Promise<WorkspaceDestinationDto[]> {
    if (!(await this.own.options(user)).allowed) return [];
    const all = await this.places.find({
      select: { id: true, name: true },
      order: { createdAt: 'ASC' },
    });
    return all.map(({ id, name }) => ({ id, name }));
  }

  async list(owner: AuthenticatedUser): Promise<WorkspaceCopyDto[]> {
    const rows = await this.copies.find({
      where: { ownerUserId: owner.userId },
      relations: { destination: true },
      order: { createdAt: 'DESC' },
      take: COPIES_SHOWN,
    });
    return rows.map(shown);
  }

  /** Where the daily backup goes, or null for none. */
  async keepOn(
    owner: AuthenticatedUser,
    id: string,
    destinationId: string | null,
  ): Promise<void> {
    await this.own.owned(owner, id);
    if (destinationId) await this.place(destinationId);
    await this.workspaces.update(
      { id },
      { backupDestinationId: destinationId, lastBackupError: null },
    );
  }

  async take(owner: AuthenticatedUser, id: string): Promise<WorkspaceCopyDto> {
    const workspace = await this.own.owned(owner, id);
    if (!workspace.backupDestinationId) {
      throw refused(
        WORKSPACE_CODE.NO_DESTINATION,
        `Choose where the backups of ${workspace.name} go first.`,
      );
    }
    if (!workspace.generation) {
      throw refused(
        WORKSPACE_CODE.NOT_ON,
        `${workspace.name} was never turned on, so it has no files yet.`,
      );
    }
    const copy = await this.begin(workspace, 'manual');
    if (!copy) {
      throw refused(
        WORKSPACE_CODE.BUSY,
        `A backup of ${workspace.name} is already being made.`,
      );
    }
    return shown(copy);
  }

  /**
   * Brought back into a new folder, beside what is there now: nothing is
   * overwritten, and the person moves what they want.
   */
  async bringBack(
    owner: AuthenticatedUser,
    id: string,
    copyId: string,
  ): Promise<WorkspaceCopyDto> {
    const workspace = await this.own.owned(owner, id);
    const copy = await this.owned(owner, copyId);
    if (copy.status !== COPY_STATUS.DONE || !copy.snapshotId) {
      throw new BadRequestException('That backup is not complete.');
    }
    if (!workspace.generation) {
      throw refused(
        WORKSPACE_CODE.NOT_ON,
        `Turn ${workspace.name} on once before bringing files back into it.`,
      );
    }
    const folder = `from-backup-${stamp(new Date())}`;
    const { affected } = await this.copies
      .createQueryBuilder()
      .update()
      .set({
        returnStatus: COPY_STATUS.RUNNING,
        returnFolder: `/work/${folder}`,
        returnWorkspaceId: id,
        seenAt: new Date(),
      })
      .where(
        `"id" = :copyId AND ("returnStatus" IS NULL OR "returnStatus" <> 'running')`,
        { copyId },
      )
      .execute();
    if (!affected) {
      throw refused(
        WORKSPACE_CODE.BUSY,
        'That backup is already being brought back.',
      );
    }
    this.inBackground(this.carryBack(workspace, copy, folder));
    return shown(await this.owned(owner, copyId));
  }

  async forget(owner: AuthenticatedUser, copyId: string): Promise<void> {
    const copy = await this.owned(owner, copyId);
    if (
      copy.status === COPY_STATUS.RUNNING ||
      copy.returnStatus === COPY_STATUS.RUNNING
    ) {
      throw refused(WORKSPACE_CODE.BUSY, 'That backup is in use now.');
    }
    if (copy.snapshotId) {
      await this.kopia.deleteSnapshots(
        await this.repository(copy.sourceId, copy.destinationId),
        [copy.snapshotId],
      );
    }
    await this.copies.delete({ id: copyId });
  }

  @Cron(CronExpression.EVERY_10_MINUTES)
  async sweep(now = new Date()): Promise<void> {
    await this.giveUpSilent(now);
    const kept = await this.workspaces.findBy({
      backupDestinationId: Not(IsNull()),
      ownerUserId: Not(IsNull()),
      status: Not(WORKSPACE_STATUS.DELETING),
    });
    for (const workspace of kept) {
      const last = await this.copies.findOne({
        where: { workspaceId: workspace.id },
        order: { createdAt: 'DESC' },
      });
      if (copyDue(workspace, last, now)) await this.begin(workspace, 'daily');
    }
  }

  /** Resolves when nothing begun by this copy of Flui is still under way. */
  async idle(): Promise<void> {
    while (this.working.size) await Promise.all(this.working);
  }

  /** Null when one is being made already, by this copy of Flui or another. */
  private async begin(
    workspace: WorkspaceEntity,
    trigger: CopyTrigger,
  ): Promise<WorkspaceCopyEntity | null> {
    const { identifiers } = await this.copies
      .createQueryBuilder()
      .insert()
      .values({
        ownerUserId: workspace.ownerUserId!,
        workspaceId: workspace.id,
        sourceId: workspace.id,
        sourceName: workspace.name,
        destinationId: workspace.backupDestinationId!,
        trigger,
      })
      .orIgnore()
      .execute();
    const id = identifiers[0]?.id as string | undefined;
    if (!id) return null;
    const copy = await this.copies.findOneOrFail({
      where: { id },
      relations: { destination: true },
    });
    this.inBackground(this.make(workspace, copy));
    return copy;
  }

  private async make(
    workspace: WorkspaceEntity,
    copy: WorkspaceCopyEntity,
  ): Promise<void> {
    await this.whileSeen(copy.id, async () => {
      try {
        const kubeconfig = await this.runtime.kubeconfigOf(workspace.clusterId);
        const repository = await this.repository(
          copy.sourceId,
          copy.destinationId,
        );
        const source = await this.engine.sourceVolume(
          kubeconfig,
          workspace.namespace,
          FILES_CLAIM,
        );
        const outcome = await this.engine.snapshot({
          kubeconfig,
          repositoryKey: kopiaRepositoryLabel(
            copy.destinationId,
            copy.sourceId,
          ),
          credentials: repository,
          job: {
            jobName: kopiaJobName('snap', copy.id),
            namespace: workspace.namespace,
            appId: copy.sourceId,
            volumeName: FILES_CLAIM,
            location: repository.location,
            retention: RETENTION,
            applyRetention: true,
            pin: false,
            description: copy.sourceName,
            trigger: 'scheduled',
            sqlite: false,
            verify: false,
            nodeName: source.nodeName,
            sizeGb: source.sizeGb,
            labels: labelsOf(workspace),
            owner: this.ownerOf(workspace),
          },
        });
        const snapshotId = outcome.primary!.id;
        if (!SNAPSHOT_ID.test(snapshotId)) {
          throw new Error('The backup reported no usable name');
        }
        const finishedAt = new Date();
        await this.copies.update(
          { id: copy.id },
          {
            status: COPY_STATUS.DONE,
            snapshotId,
            sizeBytes: String(outcome.primary?.rootEntry?.summ?.size ?? 0),
            finishedAt,
          },
        );
        await this.workspaces.update(
          { id: workspace.id },
          { lastBackupAt: finishedAt, lastBackupError: null },
        );
        await this.follow(
          copy,
          outcome.listed.map((s) => s.id),
        );
        await this.news.backedUp(workspace);
      } catch (error) {
        this.logger.warn(
          `The files of Workspace ${workspace.id} were not backed up: ${String(error)}`,
        );
        await this.notMade(workspace.id, copy.id);
      }
    });
  }

  private async carryBack(
    workspace: WorkspaceEntity,
    copy: WorkspaceCopyEntity,
    folder: string,
  ): Promise<void> {
    await this.whileSeen(copy.id, async () => {
      let returnStatus: WorkspaceCopyEntity['returnStatus'] = COPY_STATUS.DONE;
      try {
        const kubeconfig = await this.runtime.kubeconfigOf(workspace.clusterId);
        const repository = await this.repository(
          copy.sourceId,
          copy.destinationId,
        );
        const target = await this.engine.sourceVolume(
          kubeconfig,
          workspace.namespace,
          FILES_CLAIM,
        );
        await this.engine.restore({
          kubeconfig,
          repositoryKey: kopiaRepositoryLabel(
            copy.destinationId,
            copy.sourceId,
          ),
          credentials: repository,
          job: {
            jobName: kopiaJobName('restore', `${copy.id}/${folder}`),
            namespace: workspace.namespace,
            repositoryAppId: copy.sourceId,
            location: repository.location,
            targetPvcName: FILES_CLAIM,
            primarySnapshotId: copy.snapshotId!,
            targetDirectory: folder,
            nodeName: target.nodeName,
            sizeGb: target.sizeGb,
            labels: labelsOf(workspace),
            owner: this.ownerOf(workspace),
          },
        });
      } catch (error) {
        this.logger.warn(
          `Backup ${copy.id} was not brought back: ${String(error)}`,
        );
        returnStatus = COPY_STATUS.FAILED;
      }
      await this.copies.update({ id: copy.id }, { returnStatus });
    });
  }

  /** One whose copy of Flui stopped: said to be over, and its key taken away. */
  private async giveUpSilent(now: Date): Promise<void> {
    const seenAt = LessThan(new Date(now.getTime() - SILENT_MS));
    const silent = await this.copies.find({
      where: [
        { status: COPY_STATUS.RUNNING, seenAt },
        { returnStatus: COPY_STATUS.RUNNING, seenAt },
      ],
    });
    for (const copy of silent) {
      const making = copy.status === COPY_STATUS.RUNNING;
      const at = making ? copy.workspaceId : copy.returnWorkspaceId;
      if (making) await this.notMade(copy.workspaceId, copy.id);
      else {
        await this.copies.update(
          { id: copy.id },
          { returnStatus: COPY_STATUS.FAILED },
        );
      }
      const folder = copy.returnFolder?.replace('/work/', '') ?? '';
      const job = making
        ? kopiaJobName('snap', copy.id)
        : kopiaJobName('restore', `${copy.id}/${folder}`);
      await this.clearJob(at, job).catch((error) =>
        this.logger.warn(`Job ${job} was not removed: ${String(error)}`),
      );
    }
  }

  private async clearJob(workspaceId: string | null, job: string) {
    const workspace = workspaceId
      ? await this.workspaces.findOneBy({ id: workspaceId })
      : null;
    if (!workspace) return;
    const kubeconfig = await this.runtime.kubeconfigOf(workspace.clusterId);
    for (const [kind, name] of [
      ['Job', job],
      ['Secret', kopiaSecretName(job)],
    ]) {
      await this.kube
        .deleteResource(kubeconfig, kind, name, workspace.namespace)
        .catch(() => undefined);
    }
  }

  private async notMade(
    workspaceId: string | null,
    copyId: string,
  ): Promise<void> {
    const { affected } = await this.copies.update(
      { id: copyId, status: COPY_STATUS.RUNNING },
      { status: COPY_STATUS.FAILED, finishedAt: new Date() },
    );
    if (!affected || !workspaceId) return;
    const workspace = await this.workspaces.findOneBy({ id: workspaceId });
    if (!workspace || workspace.status === WORKSPACE_STATUS.DELETING) return;
    await this.workspaces.update(
      { id: workspaceId },
      { lastBackupError: NOT_MADE },
    );
    await this.news.notBackedUp(workspace);
  }

  /** The destination keeps the last days and weeks; the list says the same. */
  private async follow(
    copy: WorkspaceCopyEntity,
    kept: string[],
  ): Promise<void> {
    if (!kept.length) return;
    await this.copies.delete({
      sourceId: copy.sourceId,
      destinationId: copy.destinationId,
      status: COPY_STATUS.DONE,
      snapshotId: Not(In(kept)),
    });
  }

  private async whileSeen(id: string, work: () => Promise<void>) {
    const beat = setInterval(
      () =>
        void this.copies
          .update({ id }, { seenAt: new Date() })
          .catch(() => undefined),
      BEAT_MS,
    );
    try {
      await work();
    } finally {
      clearInterval(beat);
    }
  }

  private inBackground(work: Promise<void>): void {
    const kept = work
      .catch((error) => this.logger.warn(String(error)))
      .finally(() => this.working.delete(kept));
    this.working.add(kept);
  }

  private ownerOf(workspace: WorkspaceEntity) {
    return { uid: workspace.uid, priorityClassName: WORKSPACE_PRIORITY_CLASS };
  }

  private async repository(sourceId: string, destinationId: string) {
    const place = await this.place(destinationId);
    const { accessKey, secretKey } = this.destinations.toCredentials(place);
    return {
      appId: sourceId,
      location: kopiaLocation(place, sourceId),
      password: deriveKopiaPassword(
        await this.destinations.passphraseFor(place),
        sourceId,
      ),
      accessKeyId: accessKey,
      secretAccessKey: secretKey,
    };
  }

  private async place(id: string): Promise<BackupDestinationEntity> {
    const place = await this.places.findOneBy({ id });
    if (!place) throw new NotFoundException('There is no such destination');
    return place;
  }

  private async owned(
    owner: AuthenticatedUser,
    id: string,
  ): Promise<WorkspaceCopyEntity> {
    const copy = await this.copies.findOne({
      where: { id, ownerUserId: owner.userId },
      relations: { destination: true },
    });
    if (!copy) throw new NotFoundException('There is no such backup');
    return copy;
  }
}

const labelsOf = (workspace: WorkspaceEntity) => ({
  [WORKSPACE_LABEL]: workspace.id,
  [COPY_LABEL]: 'true',
});

function stamp(at: Date): string {
  return at
    .toISOString()
    .slice(0, 19)
    .replaceAll(/[-:]/g, '')
    .replace('T', '-');
}

function shown(copy: WorkspaceCopyEntity): WorkspaceCopyDto {
  return {
    id: copy.id,
    workspaceId: copy.workspaceId,
    workspaceName: copy.sourceName,
    destination: copy.destination?.name ?? '',
    status: copy.status,
    trigger: copy.trigger,
    sizeBytes: copy.sizeBytes === null ? null : Number(copy.sizeBytes),
    createdAt: copy.createdAt,
    finishedAt: copy.finishedAt,
    broughtBack: copy.returnStatus,
    broughtBackTo: copy.returnFolder,
  };
}
