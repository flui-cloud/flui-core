import type { DataSource } from 'typeorm';
import type { BackupArtifactRepository } from '../../backups/repositories/backup-artifact.repository';
import type { BackupDestinationRepository } from '../../backups/repositories/backup-destination.repository';
import type { ContinuousBackupEngineRegistry } from '../../backups/services/continuous-backup-engine.registry';
import type { KubePortForwardService } from '../../database-console/services/kube-port-forward.service';
import type { KubernetesService } from '../../infrastructure/shared/services/kubernetes.service';
import type { EncryptionService } from '../../shared/encryption/services/encryption.service';
import type { InstanceJobsService } from '../data/instance-jobs.service';
import type { AskingPersonService } from '../data/real/asking-person.service';
import { EngineCopyService } from '../data/real/engine-copy.service';
import { OriginalLookService } from '../data/real/original-look.service';
import { OriginalSecretsService } from '../data/real/original-secrets.service';
import type { OriginalStopService } from '../data/real/original-stop.service';
import { RealCopyService } from '../data/real/real-copy.service';
import { VolumeCopyService } from '../data/real/volume-copy.service';
import type { ArchiveWayService } from '../data/restored/archive-way.service';
import { RestoredDataService } from '../data/restored/restored-data.service';
import { RestoredJobsService } from '../data/restored/restored-jobs.service';

/** The service that copies a running original with what it is made of, over the parts given. */
export function wireRealCopy(
  k8s: KubernetesService,
  encryption: EncryptionService,
  db: DataSource,
  tunnels: KubePortForwardService,
  stops: OriginalStopService,
): RealCopyService {
  const secrets = new OriginalSecretsService(k8s, encryption);
  const originals = new OriginalLookService(k8s, tunnels, secrets);
  return new RealCopyService(
    k8s,
    db,
    stops,
    secrets,
    originals,
    new VolumeCopyService(k8s, secrets, originals),
    new EngineCopyService(k8s, secrets, originals),
  );
}

type RestoredParts = [
  k8s: KubernetesService,
  jobs: InstanceJobsService,
  person: AskingPersonService,
  artifacts: BackupArtifactRepository,
  destinations: BackupDestinationRepository,
  engines: ContinuousBackupEngineRegistry,
  archives: ArchiveWayService,
];

export function wireRestoredData(
  ...[
    k8s,
    jobs,
    person,
    artifacts,
    destinations,
    engines,
    archives,
  ]: RestoredParts
): RestoredDataService {
  return new RestoredDataService(
    k8s,
    jobs,
    person,
    artifacts,
    destinations,
    archives,
    new RestoredJobsService(k8s, artifacts, destinations, engines),
  );
}
