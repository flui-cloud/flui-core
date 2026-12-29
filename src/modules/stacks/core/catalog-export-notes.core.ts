import { ApplicationEntity } from '../../applications/entities/application.entity';
import {
  CONNECTION_URL_KEY,
  DIRECT_URL_KEY,
} from '../../attached-services/connection-url.core';
import { CatalogAppDefinitionEntity } from '../../catalog/entities/catalog-app-definition.entity';
import { CatalogInstallEntity } from '../../catalog/entities/catalog-install.entity';

/** A database carries its own address as a link: it is not a link to anything else. */
const OWN_ADDRESS = new Set([CONNECTION_URL_KEY, DIRECT_URL_KEY]);

/** What the file of a stack leaves out of a catalog installation, said to who exports it. */
export function catalogExportNotes(
  install: CatalogInstallEntity,
  apps: ApplicationEntity[],
  definition: CatalogAppDefinitionEntity,
  variables: string[],
): string[] {
  const { displayName } = install;
  const added = apps
    .flatMap((a) => a.env ?? [])
    .filter((e) => e.source === 'user' && !variables.includes(e.name))
    .map((e) => e.name);
  const linked = apps.some((a) =>
    (a.env ?? []).some((e) => e.source === 'link' && !OWN_ADDRESS.has(e.name)),
  );
  return [
    definition.ownerUserId &&
      `"${displayName}" was installed from a file of its own, not from the shared catalog: only who installed that file can import it.`,
    Object.keys(install.resourceOverrides ?? {}).length > 0 &&
      `The size chosen for "${displayName}" is not in the file: it is created with the size the catalog gives it.`,
    install.restored?.imageTag &&
      `"${displayName}" runs ${install.restored.imageTag}, the version its backup was taken from, which is not in the file: it is created with the version the catalog gives it.`,
    install.identityInstallId &&
      `"${displayName}" signs its users in with an identity service of this installation, which is not in the file: it is created with the sign-in of Flui, for your team.`,
    added.length > 0 &&
      `Variables changed on "${displayName}" after it was installed are not in the file: ${[...new Set(added)].join(', ')}.`,
    linked &&
      `What "${displayName}" is connected to is not in the file: connect it again after the import.`,
  ].filter((note): note is string => !!note);
}
