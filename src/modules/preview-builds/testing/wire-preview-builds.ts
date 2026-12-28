import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import { ForkBuildsService } from '../services/fork-builds.service';
import { PreviewBuildProgressService } from '../services/preview-build-progress.service';
import { PreviewBuildRowsService } from '../services/preview-build-rows.service';
import { PreviewBuildTargetsService } from '../services/preview-build-targets.service';
import { PreviewBuildsService } from '../services/preview-builds.service';
import { PreviewGithubService } from '../services/preview-github.service';
import { PreviewWorkflowFilesService } from '../services/preview-workflow-files.service';
import { PreviewWorkflowRemovalService } from '../services/preview-workflow-removal.service';
import { PreviewWorkflowsService } from '../services/preview-workflows.service';
import { PreviewedApplicationsService } from '../services/previewed-applications.service';

/** The builds as the module puts them together, over what a test hands in. */
export function wirePreviewBuilds(
  builds: never,
  releases: never,
  workflows: never,
  github: PreviewGithubService,
  images: never,
  forks: ForkBuildsService,
): PreviewBuildsService {
  const rows = new PreviewBuildRowsService(builds);
  const targets = new PreviewBuildTargetsService(github);
  return new PreviewBuildsService(
    builds,
    releases,
    workflows,
    github,
    images,
    forks,
    rows,
    targets,
    new PreviewBuildProgressService(
      builds,
      workflows,
      github,
      images,
      forks,
      rows,
      targets,
    ),
  );
}

type PreviewWorkflowsParts = [
  workflows: never,
  previews: never,
  applications: never,
  repositories: never,
  source: never,
  builds: never,
  registry: never,
  github: never,
  commits: never,
  encryption: EncryptionService,
  config: never,
];

/** The same for the workflows in the repositories. */
export function wirePreviewWorkflows(
  ...[
    workflows,
    previews,
    applications,
    repositories,
    source,
    builds,
    registry,
    github,
    commits,
    encryption,
    config,
  ]: PreviewWorkflowsParts
): PreviewWorkflowsService {
  const previewed = new PreviewedApplicationsService(
    applications,
    repositories,
  );
  return new PreviewWorkflowsService(
    workflows,
    applications,
    previewed,
    new PreviewWorkflowFilesService(source, builds, registry, config),
    new PreviewWorkflowRemovalService(
      workflows,
      previews,
      applications,
      previewed,
      registry,
      github,
      commits,
    ),
    registry,
    github,
    commits,
    encryption,
  );
}
