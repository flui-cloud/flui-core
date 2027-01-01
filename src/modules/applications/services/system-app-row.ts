import { Logger } from '@nestjs/common';
import { Repository } from 'typeorm';
import { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import { isRetired } from '../../infrastructure/clusters/utils/rebuild-scope.util';
import { ReconciliationStatus } from '../../infrastructure/shared/enums/reconciliation-status.enum';
import { ApplicationEntity } from '../entities/application.entity';
import { ApplicationsRepository } from '../repositories/applications.repository';
import { AppResourcesRepository } from '../repositories/app-resources.repository';
import { RawManifestSourceConfig } from '../interfaces/source-config.interface';
import {
  RETIRED_SYSTEM_APPS,
  SystemAppDefinition,
} from '../constants/system-app-catalog';
import {
  FLUI_CONTROL_NAMESPACE,
  FLUI_LEGACY_CONTROL_NAMESPACE,
} from '../../infrastructure/clusters/constants';
import { readDeclaredProvenance } from '../constants/app-provenance';
import { ApplicationCategory } from '../enums/application-category.enum';
import { ApplicationKind } from '../enums/application-kind.enum';
import { ApplicationStatus } from '../enums/application-status.enum';
import { ApplicationExposure } from '../enums/application-exposure.enum';

export function systemAppRow(
  appDef: SystemAppDefinition,
  clusterId: string,
  resolvedPort: number | null,
  provenance: ReturnType<typeof readDeclaredProvenance>,
): Partial<ApplicationEntity> {
  const slug = appDef.k8sAppLabel;
  return {
    name: appDef.name,
    slug,
    description: appDef.description,
    category: ApplicationCategory.SYSTEM,
    kind: ApplicationKind.SYSTEM,
    sourceType: appDef.sourceType,
    clusterId,
    k8sNamespace: appDef.k8sNamespace,
    port: resolvedPort,
    status: ApplicationStatus.RUNNING,
    exposure: appDef.exposure ?? ApplicationExposure.CLUSTER,
    reconciliationStatus: ReconciliationStatus.IN_SYNC,
    lastReconciliationAt: new Date(),
    sourceConfig: {
      type: 'raw_manifest',
      manifests: [],
    } as RawManifestSourceConfig,
    systemProtected: true,
    ownerKind: provenance.ownerKind,
    ownerRef: provenance.ownerRef,
    labels: {
      app: appDef.k8sAppLabel,
      'app.kubernetes.io/managed-by': 'flui-cloud',
    },
    // System apps are deployed out-of-band (bootstrap scripts / Helm), so Flui
    // does not own their manifests. Drift is expected and auto-heal is impossible
    // because no desiredManifest is stored during discovery — we observe readiness
    // but suppress drift alerts. Policy can be overridden later per-app if needed.
    metadata: { driftPolicy: 'ignore' },
  };
}

export interface RetiredRowAdoptionDeps {
  applications: Pick<ApplicationsRepository, 'findBySlug' | 'update'>;
  clusters: Pick<Repository<ClusterEntity>, 'findOne'>;
  resources: Pick<AppResourcesRepository, 'deleteByApplicationId'>;
  logger: Pick<Logger, 'log'>;
}

/**
 * A platform restore loads the old installation's rows, its platform
 * components among them, on the control cluster it then retires. Slugs are
 * unique, so the new installation's component takes that row over instead of
 * failing to record itself; a row on a cluster still in service is left alone.
 */
export async function adoptRetiredRow(
  deps: RetiredRowAdoptionDeps,
  slug: string,
  clusterId: string,
  fields: Partial<ApplicationEntity>,
): Promise<ApplicationEntity | null> {
  const held = await deps.applications.findBySlug(slug);
  if (!held || held.clusterId === clusterId) return null;
  const owner = await deps.clusters.findOne({
    where: { id: held.clusterId },
  });
  if (owner && !isRetired(owner)) return null;

  await deps.resources.deleteByApplicationId(held.id);
  const adopted = await deps.applications.update(held.id, {
    ...fields,
    deletedAt: null,
  });
  deps.logger.log(
    `Took over ${slug} (${held.id}) from retired cluster ${held.clusterId}`,
  );
  return adopted;
}

/**
 * Drops the row of an app a release took off the platform, once neither
 * namespace runs it. The row is deleted outright, or its slug would stay taken
 * for whoever installs that app as their own.
 */
export async function forgetRetiredApps(
  applications: Pick<ApplicationsRepository, 'forgetProjection'>,
  existing: ReadonlyMap<string, Pick<ApplicationEntity, 'id' | 'name'>>,
  deployment: (name: string, namespace: string) => Promise<unknown>,
  logger: Pick<Logger, 'log'>,
): Promise<Array<{ name: string; error: string }>> {
  const errors: Array<{ name: string; error: string }> = [];
  for (const label of RETIRED_SYSTEM_APPS) {
    const row = existing.get(label);
    if (!row) continue;
    try {
      const running = await Promise.all(
        [FLUI_CONTROL_NAMESPACE, FLUI_LEGACY_CONTROL_NAMESPACE].map((ns) =>
          deployment(label, ns),
        ),
      );
      if (running.some(Boolean)) continue;
      await applications.forgetProjection(row.id);
      logger.log(`${row.name} is no longer part of the platform`);
    } catch (error) {
      errors.push({ name: row.name, error: (error as Error).message });
    }
  }
  return errors;
}
