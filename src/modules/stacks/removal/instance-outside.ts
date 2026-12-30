import { Inject, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Not, Repository } from 'typeorm';
import { AppBuildEntity } from '../../app-builds/entities/app-build.entity';
import { AppBuildStatus } from '../../app-builds/enums/app-build-status.enum';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ApplicationWorkflowService } from '../../applications/services/application-workflow.service';
import { BackupArtifactEntity } from '../../backups/entities/backup-artifact.entity';
import {
  isLastBackup,
  isUnfinishedLastBackup,
} from '../../backups/utils/last-backup.util';
import { ArtifactLocationState } from '../../backups/enums/artifact-location-state.enum';
import {
  FLUI_REGISTRY_CONFIG,
  FluiRegistryConfig,
} from '../../flui-registry/flui-registry.config';
import { registrySecretNames } from '../../flui-registry/registry-image';
import { RepositoriesRepository } from '../../repositories/repositories/repositories.repository';
import { fluiWorkflowFileName } from '../../repositories/services/github-workflow.service';
import { webhookSecretName } from '../../repositories/services/webhook-secret';
import { LAST_BACKUP, isWantedBackup } from '../last-backup/last-backup.core';
import { Remain, RemovalScope, nameOf } from './removal-scope';

const ON_GITHUB = 'ghcr.io/';
const NOT_THERE = new Set([
  ArtifactLocationState.MISSING,
  ArtifactLocationState.EXPIRED,
]);

/**
 * What was made for the applications of an instance in places Flui removes
 * nothing from by itself. Read from what Flui recorded, never from those
 * places, and only what names nothing else: a webhook or a secret a whole
 * repository shares is not the instance's.
 */
@Injectable()
export class InstanceOutside {
  constructor(
    @InjectRepository(AppBuildEntity)
    private readonly builds: Repository<AppBuildEntity>,
    @InjectRepository(ApplicationEntity)
    private readonly applications: Repository<ApplicationEntity>,
    @InjectRepository(BackupArtifactEntity)
    private readonly artifacts: Repository<BackupArtifactEntity>,
    private readonly repositories: RepositoriesRepository,
    private readonly workflows: ApplicationWorkflowService,
    @Inject(FLUI_REGISTRY_CONFIG) private readonly registry: FluiRegistryConfig,
  ) {}

  async list(scope: RemovalScope): Promise<Remain[]> {
    const { applications, instance, recorded } = scope;
    const doubtful = recorded.applications.filter(
      (app) => app.deletedAt && !applications.includes(app),
    );
    const found: Omit<Remain, 'outside'>[] = doubtful.map((app) => ({
      kind: 'application',
      name: nameOf(app),
      reason:
        'It was deleted earlier and was not shown to be only of this instance, so Flui did not look for what it left.',
    }));
    const asked = instance.dataWanted?.lastBackup;
    if (asked && !isWantedBackup(asked) && asked.without) {
      found.push({
        kind: LAST_BACKUP,
        name: instance.code,
        reason: `It was removed without one. ${asked.without}`,
      });
    }
    if (applications.length) {
      found.push(
        ...(await this.imagesOf(applications)),
        ...(await this.backupsOf(applications)),
      );
      for (const app of applications) {
        found.push(...(await this.inRepository(app, scope.instance.code)));
      }
    }
    return found.map((r) => ({ ...r, outside: true }));
  }

  private async imagesOf(applications: ApplicationEntity[]): Promise<Remain[]> {
    const ids = applications.map((app) => app.id);
    const built = await this.builds.find({
      where: {
        applicationId: In(ids),
        status: AppBuildStatus.COMPLETED,
        imageRef: Not(IsNull()),
      },
    });
    const refs = [...new Set(built.map((b) => b.imageRef!))].filter((ref) =>
      ref.startsWith(ON_GITHUB),
    );
    const shared = refs.length ? await this.usedElsewhere(refs, ids) : [];
    const tags = new Map<string, string[]>();
    for (const ref of refs.filter((r) => !shared.includes(r))) {
      const at = ref.lastIndexOf(':');
      const image = ref.slice(0, at);
      tags.set(image, [...(tags.get(image) ?? []), ref.slice(at + 1)]);
    }
    const left: Remain[] = [...tags].map(([name, found]) => ({
      kind: 'images',
      name,
      where: 'GitHub',
      reason: `Built for this instance: ${found.join(', ')}.`,
    }));
    if (this.registry.mode === 'flui') return left;
    for (const app of applications.filter((a) => a.imageRegistryHost)) {
      left.push({
        kind: 'images',
        name: nameOf(app),
        where: app.imageRegistryHost!,
        reason: 'The image registry of Flui is off now, so they stay in it.',
      });
    }
    return left;
  }

  private async usedElsewhere(
    refs: string[],
    own: string[],
  ): Promise<string[]> {
    const others = [
      ...(await this.builds.find({
        where: { imageRef: In(refs), applicationId: Not(In(own)) },
      })),
      ...(await this.applications.find({
        where: { imageRef: In(refs), id: Not(In(own)) },
      })),
    ];
    return others.map((o) => o.imageRef!);
  }

  private async backupsOf(
    applications: ApplicationEntity[],
  ): Promise<Remain[]> {
    const left = new Map<string, Remain & { until: (Date | null)[] }>();
    const last: Remain[] = [];
    for (const artifact of await this.artifacts.find({
      where: { applicationId: In(applications.map((app) => app.id)) },
      relations: { locations: { destination: true } },
    })) {
      const app = applications.find((a) => a.id === artifact.applicationId)!;
      // One that came to nothing is no backup, and what it left goes by itself.
      if (isUnfinishedLastBackup(artifact)) continue;
      for (const { destination, state } of artifact.locations) {
        if (NOT_THERE.has(state)) continue;
        if (isLastBackup(artifact)) {
          last.push({
            kind: LAST_BACKUP,
            name: nameOf(app),
            where: destination.name,
            reason: `Kept until ${dayOf(artifact.expiresAt)}, and then deleted. Until then it can be restored into a new database, or deleted, among the backups.`,
          });
          continue;
        }
        const key = `${app.id}/${destination.id}`;
        const known = left.get(key) ?? {
          kind: 'backups',
          name: nameOf(app),
          where: destination.name,
          until: [],
        };
        known.until.push(artifact.expiresAt ?? null);
        left.set(key, known);
      }
    }
    const others = [...left.values()].map(({ until, ...backup }) => ({
      ...backup,
      reason: `${until.length === 1 ? '1 copy' : `${until.length} copies`}, ${keptUntil(until)}.`,
    }));
    return [...last, ...others];
  }

  /** Named after the application, whose name ends with the code of the instance. */
  private async inRepository(
    app: ApplicationEntity,
    code: string,
  ): Promise<Remain[]> {
    const { slug, webhookToken, imageRegistryHost } = app;
    const committed = app.buildPath === 'github-actions' && !!webhookToken;
    if (!committed || !slug.endsWith(`-${code}`)) return [];
    const source = app.sourceConfig as { repositoryId?: string } | undefined;
    const repository =
      source?.repositoryId &&
      (await this.repositories.findOwnedById(source.repositoryId, app.userId));
    const where = repository
      ? repository.repositoryFullName
      : 'a repository that is no longer connected';
    const secrets = [
      ...(this.workflows.isBackendPollingOnly()
        ? []
        : [webhookSecretName(slug)]),
      ...(imageRegistryHost ? Object.values(registrySecretNames(slug)) : []),
    ];
    return [
      {
        kind: 'build workflow',
        name: `.github/workflows/${fluiWorkflowFileName(slug)}`,
        where,
      },
      ...secrets.map((name) => ({ kind: 'repository secret', name, where })),
    ];
  }
}

function keptUntil(until: (Date | null)[]): string {
  if (until.includes(null)) {
    return 'with no date set for their removal';
  }
  const last = Math.max(...until.map((at) => at!.getTime()));
  return `the last one kept until ${dayOf(new Date(last))}`;
}

const dayOf = (at: Date): string => at.toISOString().slice(0, 10);
