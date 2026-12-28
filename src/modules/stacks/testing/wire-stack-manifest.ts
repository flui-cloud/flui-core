import { ApplicationAccessService } from '../../applications/services/application-access.service';
import { StackExportService } from '../services/stack-export.service';
import { StackImportPlannerService } from '../services/stack-import-planner.service';
import { StackManifestService } from '../services/stack-manifest.service';
import { StackMembershipService } from '../services/stack-membership.service';
import { StacksService } from '../services/stacks.service';
import { StackRepositorySourceService } from '../services/stack-repository-source.service';
import { StackCatalogSourceService } from '../services/stack-catalog-source.service';

type StackManifestParts = [
  db: never,
  apps: never,
  installs: never,
  attached: never,
  projects: never,
  access: ApplicationAccessService,
  stacks: StacksService,
  membership: StackMembershipService,
  repositories: StackRepositorySourceService,
  catalog: StackCatalogSourceService,
];

/** The files of stacks, put together over what a test hands in. */
export function wireStackManifest(
  ...[
    db,
    apps,
    installs,
    attached,
    projects,
    access,
    stacks,
    membership,
    repositories,
    catalog,
  ]: StackManifestParts
): StackManifestService {
  return new StackManifestService(
    db,
    apps,
    projects,
    access,
    membership,
    new StackExportService(
      apps,
      installs,
      attached,
      access,
      stacks,
      repositories,
      catalog,
    ),
    new StackImportPlannerService(
      db,
      apps,
      installs,
      attached,
      access,
      stacks,
      membership,
      repositories,
      catalog,
    ),
  );
}
