import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import { ApplicationService } from '../../applications/services/application.service';
import { ApplicationsRepository } from '../../applications/repositories/applications.repository';
import { AppResourcesRepository } from '../../applications/repositories/app-resources.repository';
import {
  ApplicationVolumeClaim,
  ApplicationVolumeClaimsService,
} from '../../applications/services/application-volume-claims.service';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { CatalogInstallEntity } from '../entities/catalog-install.entity';
import { BlockUsageService } from './block-usage.service';
import { CatalogInstallerService } from './catalog-installer.service';
import { formatStorageBytes } from '../../../common/utils/storage-quantity.util';
import {
  RemovalPreviewDto,
  RemovalPreviewVolumeDto,
  RemovalSnapshotOfferDto,
} from '../dto/removal-preview.dto';
import {
  ATTACHED_SERVICES_PORT,
  AttachedServiceRemoval,
  AttachedServicesPort,
} from '../../applications/interfaces/attached-services.port';
import {
  limitedTo,
  stays,
  whyItStays,
} from '../../applications/utils/services-taken.util';
import { DB_ENGINE_LABEL } from '../../database-console/engine/engine-profile';
import { BackupPolicyEntity } from '../../backups/entities/backup-policy.entity';
import { BackupArtifactEntity } from '../../backups/entities/backup-artifact.entity';
import { previewFilesGo } from '../../preview-builds/core/preview-workflow-files.core';
import { PreviewWorkflowEntity } from '../../preview-builds/entities/preview-workflow.entity';
import { describeBackupsAfterRemoval } from '../../backups/utils/deleted-application-backups.util';

const NOT_SEEN =
  'Flui does not see a connection to them made by number address, or set up ' +
  'inside another application or in its code.';

/**
 * What `DELETE /applications/:id/install` is about to take away.
 *
 * Uninstalling is the most destructive verb in the product and it never said
 * how much it destroyed. This is the half that says it, and it
 * lives in the API on purpose: the dashboard, the CLI and the MCP tool all read
 * the same sentence, which is the only way three surfaces ever agree.
 *
 * It mirrors the removal's own routing — a component of a catalog install
 * previews the WHOLE install, because that is what the delete will remove — and
 * it asks `ApplicationVolumeClaimsService` the same question the teardown sweep
 * asks, so what a person is warned about is what actually goes.
 */
const UNREACHABLE =
  'The cluster is not reachable from here, so the storage this removal ' +
  'takes with it could not be listed. It is not known to be none.';

@Injectable()
export class RemovalPreviewService {
  private readonly logger = new Logger(RemovalPreviewService.name);

  constructor(
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
    private readonly encryption: EncryptionService,
    private readonly applications: ApplicationService,
    private readonly applicationsRepository: ApplicationsRepository,
    private readonly appResources: AppResourcesRepository,
    private readonly volumeClaims: ApplicationVolumeClaimsService,
    private readonly installer: CatalogInstallerService,
    // The token, not the module: the implementation imports this one.
    @Optional()
    @Inject(ATTACHED_SERVICES_PORT)
    private readonly attachedServices?: AttachedServicesPort,
    @Optional()
    @InjectRepository(BackupPolicyEntity)
    private readonly backupPolicies?: Repository<BackupPolicyEntity>,
    @Optional()
    @InjectRepository(BackupArtifactEntity)
    private readonly backupArtifacts?: Repository<BackupArtifactEntity>,
    @Optional()
    private readonly blockUsage?: BlockUsageService,
    @Optional()
    @InjectRepository(PreviewWorkflowEntity)
    private readonly previewWorkflows?: Repository<PreviewWorkflowEntity>,
  ) {}

  /** `confirmed` narrows it to a removal already asked for. */
  async preview(
    applicationId: string,
    confirmed?: string[],
  ): Promise<RemovalPreviewDto> {
    const app = await this.applications.findById(applicationId);
    const install = await this.installer.findInstallByApplicationId(
      applicationId,
      app.clusterId,
    );

    // The blocks this application attached go with it, so they are members of
    // the removal — which is what makes `claimsOf` count their volumes. Without
    // them a preview of an application with a 10Gi Postgres says "0 volumes",
    // and the one sentence all three surfaces share would be a lie.
    const attached = await this.serviceMembers(
      applicationId,
      install,
      confirmed,
    );
    const members = [
      ...(install
        ? await this.resolveMembers(install.applicationIds ?? [], app)
        : [app]),
      ...attached.apps,
    ];
    const removes = install ? 'catalog-install' : 'application';
    const label = install
      ? `Uninstall ${install.displayName}`
      : `Delete ${app.name}`;

    const base: RemovalPreviewDto = {
      removes,
      label,
      applications: members.map((m) => ({
        id: m.id,
        name: m.name,
        slug: m.slug,
      })),
      volumes: [],
      totalBytes: 0,
      totalLabel: formatStorageBytes(0),
      volumesKnown: false,
      dataWarning: this.warn(0, 0, attached.offer),
      snapshotOffer: attached.offer,
      keptNote: attached.keptNote,
      backupNote: await this.backupNote(members.map((m) => m.id)),
      previewNote: await this.previewNote(members.map((m) => m.id)),
    };

    const cluster = await this.clusters.findOne({
      where: { id: app.clusterId },
    });
    if (!cluster?.kubeconfigEncrypted) {
      base.note = UNREACHABLE;
      return base;
    }

    let kubeconfig: string;
    try {
      kubeconfig = this.encryption.decrypt(cluster.kubeconfigEncrypted);
    } catch (err) {
      this.logger.warn(
        `removal preview could not read the kubeconfig of cluster ${cluster.id}: ${(err as Error).message}`,
      );
      base.note =
        'The cluster credentials could not be read, so the storage this ' +
        'removal takes with it could not be listed.';
      return base;
    }

    const volumes: RemovalPreviewVolumeDto[] = [];
    try {
      for (const member of members) {
        const claims = await this.claimsOf(kubeconfig, member);
        for (const claim of claims) {
          volumes.push(this.toDto(claim, member));
        }
      }
    } catch (err) {
      this.logger.warn(
        `removal preview could not list the storage on cluster ${cluster.id}: ${(err as Error).message}`,
      );
      base.note = UNREACHABLE;
      return base;
    }

    // The same claim can be reached through two members of one install when
    // they share a namespace; count the bytes once.
    const unique = new Map<string, RemovalPreviewVolumeDto>();
    for (const v of volumes) unique.set(`${v.namespace}/${v.name}`, v);
    const deduped = [...unique.values()];
    const totalBytes = deduped.reduce((sum, v) => sum + v.requestedBytes, 0);

    return {
      ...base,
      volumes: deduped,
      totalBytes,
      totalLabel: formatStorageBytes(totalBytes),
      volumesKnown: true,
      dataWarning: this.warn(deduped.length, totalBytes, attached.offer),
    };
  }

  private async previewNote(applicationIds: string[]): Promise<string | null> {
    const rows = await this.previewWorkflows
      ?.find({ where: { applicationId: In(applicationIds) } })
      .catch((err: Error) => {
        this.logger.warn(
          `removal preview could not read preview files: ${err.message}`,
        );
        return [];
      });
    if (!rows?.length) return null;
    return previewFilesGo(rows.map((r) => r.repositoryFullName));
  }

  private async backupNote(applicationIds: string[]): Promise<string | null> {
    if (!this.backupPolicies || !this.backupArtifacts) return null;
    try {
      return await describeBackupsAfterRemoval(
        this.backupPolicies,
        this.backupArtifacts,
        applicationIds,
      );
    } catch (err) {
      this.logger.warn(
        `removal preview could not read backups: ${(err as Error).message}`,
      );
      return null;
    }
  }

  /**
   * The services that go with this removal, the offer to keep their data
   * first, and the ones that stay because somebody else uses them. For an
   * application, what it attached; for a catalog install, what was installed
   * only for it.
   */
  private async serviceMembers(
    applicationId: string,
    install: CatalogInstallEntity | null,
    confirmed: string[] | undefined,
  ): Promise<{
    apps: ApplicationEntity[];
    offer: RemovalSnapshotOfferDto[];
    keptNote: string | null;
  }> {
    const apps: ApplicationEntity[] = [];
    const offer: RemovalSnapshotOfferDto[] = [];
    const kept: string[] = [];

    for (const service of limitedTo(
      await this.servicesRemoved(applicationId, install),
      confirmed,
    )) {
      if (stays(service)) {
        kept.push(whyItStays(service));
        continue;
      }
      const blockApp = service.bbApplicationId
        ? await this.applicationsRepository.findById(service.bbApplicationId)
        : null;
      const running = blockApp && !blockApp.deletedAt ? blockApp : null;
      if (running) apps.push(running);

      const engine =
        (running?.labels as Record<string, string> | undefined)?.[
          DB_ENGINE_LABEL
        ] ?? null;
      offer.push({
        serviceName: service.name,
        block: service.block,
        installId: service.catalogInstallId,
        applicationId: running?.id ?? '',
        applicationName: running?.name ?? service.name,
        engine,
        snapshotEndpoint: engine
          ? `POST /applications/${running.id}/snapshots`
          : null,
        sentence: engine
          ? `Snapshot "${service.name}" (${service.block}) before removing it — ` +
            `its data goes with it and cannot be recovered afterwards.`
          : `"${service.name}" (${service.block}) is removed with this application. ` +
            `Flui cannot snapshot it — copy anything you need out of it first.`,
      });
    }

    return {
      apps,
      offer,
      keptNote: kept.length
        ? `${kept.join(' ')} Remove it on its own when nothing needs it.`
        : null,
    };
  }

  private async servicesRemoved(
    applicationId: string,
    install: CatalogInstallEntity | null,
  ): Promise<AttachedServiceRemoval[]> {
    return (
      (install
        ? await this.blockUsage?.dependenciesOf(install)
        : await this.attachedServices?.servicesRemovedWith(applicationId)) ?? []
    );
  }

  /**
   * The one sentence. It names every service that goes, known sizes or not.
   * Null only when there is nothing of the kind to lose.
   */
  private warn(
    count: number,
    totalBytes: number,
    services: RemovalSnapshotOfferDto[],
  ): string | null {
    const names = services
      .map((s) => `"${s.serviceName}" (${s.block})`)
      .join(', ');
    if (count === 0) {
      return names
        ? `This also removes ${names}, with everything stored in it. It cannot be undone. ${NOT_SEEN}`
        : null;
    }
    const volumes = count === 1 ? '1 volume' : `${count} volumes`;
    return (
      `This also deletes ${formatStorageBytes(totalBytes)} of data in ` +
      `${volumes}${names ? `, including ${names}` : ''}. It cannot be undone.${names ? ` ${NOT_SEEN}` : ''}`
    );
  }

  private async claimsOf(
    kubeconfig: string,
    app: ApplicationEntity,
  ): Promise<ApplicationVolumeClaim[]> {
    const tracked = await this.appResources
      .findByApplicationId(app.id)
      .catch(() => []);
    return this.volumeClaims.resolveForApplication(kubeconfig, app, tracked, {
      mustAnswer: true,
    });
  }

  private toDto(
    claim: ApplicationVolumeClaim,
    app: ApplicationEntity,
  ): RemovalPreviewVolumeDto {
    return {
      name: claim.name,
      namespace: claim.namespace,
      applicationId: app.id,
      applicationName: app.name,
      requested: claim.requested,
      requestedBytes: claim.requestedBytes,
      sizeLabel: formatStorageBytes(claim.requestedBytes),
      storageClass: claim.storageClass,
      phase: claim.phase,
      attributedBy: claim.attributedBy,
    };
  }

  /**
   * The install's components, minus the ones already gone. A removal preview
   * that names a deleted sibling would be describing work nobody is about to
   * do.
   */
  private async resolveMembers(
    ids: string[],
    fallback: ApplicationEntity,
  ): Promise<ApplicationEntity[]> {
    const found: ApplicationEntity[] = [];
    for (const id of ids) {
      const app = await this.applicationsRepository.findById(id);
      if (app) found.push(app);
    }
    return found.length ? found : [fallback];
  }
}
