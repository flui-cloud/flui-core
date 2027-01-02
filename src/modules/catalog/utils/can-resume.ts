import { CatalogInstallEntity } from '../entities/catalog-install.entity';
import { CatalogAppType } from '../enums/catalog-app-type.enum';
import { CatalogInstallStatus } from '../enums/catalog-install-status.enum';

const TRIES_ALONE = 3;

/**
 * Whether a failed install can go on from where it stopped. One that made no
 * application yet has nothing to go on from, and a copy or a restore is
 * carried by whoever started it.
 */
export function canResume(install: CatalogInstallEntity): boolean {
  return (
    install.status === CatalogInstallStatus.FAILED &&
    !!install.applicationIds?.length &&
    !install.restored &&
    !install.stackInstanceId
  );
}

/** A building block is waited for by the application that asked for it, which has given up on this one. */
export function finishesAlone(install: CatalogInstallEntity): boolean {
  return (
    canResume(install) &&
    !!install.resume &&
    install.resume.tries < TRIES_ALONE &&
    install.definition?.appType !== CatalogAppType.BUILDING_BLOCK
  );
}
