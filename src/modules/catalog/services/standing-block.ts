import { ApplicationsRepository } from '../../applications/repositories/applications.repository';
import { isFirstRelease } from '../../applications/services/release-gate.core';
import { InstancePlace } from '../../stacks/core/stack-instance-names.core';
import {
  instanceBlockHasData,
  instanceBlockLeaving,
  instanceComponentExists,
} from '../../stacks/stack-errors';
import { CatalogInstallEntity } from '../entities/catalog-install.entity';
import { CatalogInstallStatus } from '../enums/catalog-install-status.enum';
import { CatalogAppDefinitionRepository } from '../repositories/catalog-app-definition.repository';
import { CatalogInstallRepository } from '../repositories/catalog-install.repository';

export interface RemovalWait {
  timeoutMs: number;
  pollMs: number;
}

interface Records {
  installs: CatalogInstallRepository;
  definitions: CatalogAppDefinitionRepository;
  applications: ApplicationsRepository;
}

/**
 * The block already in a place of a temporary instance, to be used instead of
 * a second one, which could not be recorded there. Null once the place is
 * free: one that never worked is removed first, one that did never is.
 */
export async function standingBlock(
  records: Records,
  place: InstancePlace,
  slug: string,
  remove: (installId: string) => Promise<unknown>,
  wait: RemovalWait,
): Promise<CatalogInstallEntity | null> {
  const found = await records.installs.findAtPlace(place);
  if (!found) return null;
  const { FAILED, UNINSTALLING, UNINSTALLED } = CatalogInstallStatus;
  if (found.status === FAILED) {
    if (await everWorked(records.applications, found)) {
      throw instanceBlockHasData(place.componentName, found.errorMessage);
    }
    await remove(found.id);
  }
  if ([FAILED, UNINSTALLING, UNINSTALLED].includes(found.status)) {
    if (await isGone(records.installs, found.id, wait)) return null;
    throw instanceBlockLeaving(place.componentName);
  }
  const definition = await records.definitions.findById(
    found.catalogAppDefinitionId,
  );
  if (definition?.slug !== slug) {
    throw instanceComponentExists(place.componentName);
  }
  return found;
}

async function everWorked(
  applications: ApplicationsRepository,
  install: CatalogInstallEntity,
): Promise<boolean> {
  const made = [
    ...(await applications.findByCatalogInstall(install.id)),
    ...(await applications.findByIdsLite(install.applicationIds ?? [])),
  ];
  return made.some((app) => !isFirstRelease(app));
}

async function isGone(
  installs: CatalogInstallRepository,
  id: string,
  { timeoutMs, pollMs }: RemovalWait,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (await installs.findById(id)) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  return true;
}
