import type { Repository } from 'typeorm';
import type { ApplicationEntity } from '../../applications/entities/application.entity';
import type { ApplicationManifestGeneratorService } from '../../applications/services/application-manifest-generator.service';
import type { GhcrSecretRefreshService } from '../../applications/services/ghcr-secret-refresh.service';
import type { CatalogInstallEntity } from '../../catalog/entities/catalog-install.entity';
import type { RegistryImageCopyService } from '../../flui-registry/services/registry-image-copy.service';
import type { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import type { KubernetesService } from '../../infrastructure/shared/services/kubernetes.service';
import type { EncryptionService } from '../../shared/encryption/services/encryption.service';
import type { ComponentRepositoryService } from '../data/component-repository.service';
import type { DefinitionsService } from '../data/definitions/definitions.service';
import { InstanceDataService } from '../data/instance-data.service';
import type { InstanceJobsService } from '../data/instance-jobs.service';
import type { InstancePauseService } from '../data/instance-pause.service';
import { InstanceRenewalService } from '../data/instance-renewal.service';
import { InstanceSavesService } from '../data/instance-saves.service';
import { InstanceStepsService } from '../data/instance-steps.service';
import type { InstanceVolumesService } from '../data/instance-volumes.service';
import type { AskingPersonService } from '../data/real/asking-person.service';
import type { BackupDataService } from '../data/real/backup-data.service';
import { CopiedDataRemovalService } from '../data/real/copied-data-removal.service';
import { CopiedSettingsService } from '../data/real/copied-settings.service';
import type { FreshBackupsService } from '../data/real/fresh-backups.service';
import type { OriginalStopService } from '../data/real/original-stop.service';
import { RealCopyService } from '../data/real/real-copy.service';
import { RealDataService } from '../data/real/real-data.service';
import type { StepPlansService } from '../data/step-plans.service';
import { StepRunnerService } from '../data/step-runner.service';
import { StepTargetsService } from '../data/step-targets.service';
import { WholeVolumesService } from '../data/whole-volumes.service';
import type { CopyComponentsService } from '../executor/copy-components.service';
import type { InstanceSpaceService } from '../services/instance-space.service';

type RunnerParts = [
  jobs: InstanceJobsService,
  copies: RealCopyService,
  repository: ComponentRepositoryService,
  space: InstanceSpaceService,
  generator: ApplicationManifestGeneratorService,
  pullSecrets: GhcrSecretRefreshService,
  images: RegistryImageCopyService,
  k8s: KubernetesService,
  encryption: EncryptionService,
];

export function wireStepRunner(
  ...[
    jobs,
    copies,
    repository,
    space,
    generator,
    pullSecrets,
    images,
    k8s,
    encryption,
  ]: RunnerParts
): StepRunnerService {
  return new StepRunnerService(
    jobs,
    copies,
    repository,
    new StepTargetsService(jobs, space, generator, pullSecrets, images, k8s),
    encryption,
  );
}

/** The service that works on the data of a copy, over the parts given. */
export function wireInstanceData(parts: {
  installs: Repository<CatalogInstallEntity>;
  applications: Repository<ApplicationEntity>;
  clusters: Repository<ClusterEntity>;
  components: CopyComponentsService;
  plans: StepPlansService;
  runner: StepRunnerService;
  jobs: InstanceJobsService;
  pauses: InstancePauseService;
  volumes: InstanceVolumesService;
  person: AskingPersonService;
  copies: RealCopyService;
  encryption: EncryptionService;
  backups: BackupDataService;
  fresh: FreshBackupsService;
  definitions: DefinitionsService;
  stops: OriginalStopService;
}): InstanceDataService {
  const { applications, clusters, components, plans, runner, jobs } = parts;
  const { pauses, volumes, copies, encryption, stops } = parts;
  const saves = new InstanceSavesService(
    components,
    runner,
    pauses,
    volumes,
    new WholeVolumesService(runner, pauses, volumes),
  );
  const real = new RealDataService(
    applications,
    clusters,
    parts.person,
    copies,
    runner,
    encryption,
    parts.backups,
    parts.fresh,
    stops,
    new CopiedSettingsService(applications, copies, encryption),
  );
  const steps = new InstanceStepsService(
    components,
    plans,
    runner,
    pauses,
    real,
  );
  return new InstanceDataService(
    clusters,
    components,
    runner,
    jobs,
    pauses,
    saves,
    real,
    new CopiedDataRemovalService(
      applications,
      clusters,
      copies,
      jobs,
      pauses,
      volumes,
      encryption,
    ),
    copies,
    encryption,
    parts.definitions,
    stops,
    steps,
    new InstanceRenewalService(
      parts.installs,
      components,
      runner,
      pauses,
      volumes,
      saves,
      real,
      copies,
      steps,
    ),
  );
}
