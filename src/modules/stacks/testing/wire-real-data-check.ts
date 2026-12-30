import type { Repository } from 'typeorm';
import type { ApplicationEntity } from '../../applications/entities/application.entity';
import type { ApplicationAccessService } from '../../applications/services/application-access.service';
import type { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import type { EncryptionService } from '../../shared/encryption/services/encryption.service';
import type { BackupDataService } from '../data/real/backup-data.service';
import type { OriginalStopCheckService } from '../data/real/original-stop-check.service';
import type { RealCopyService } from '../data/real/real-copy.service';
import { RealDataAccessService } from '../data/real/real-data-access.service';
import { RealDataCheckService } from '../data/real/real-data-check.service';
import { RealDataLookService } from '../data/real/real-data-look.service';
import type { StepPlansService } from '../data/step-plans.service';
import type { InstanceSpaceService } from '../services/instance-space.service';

type CheckParts = [
  applications: Repository<ApplicationEntity>,
  clusters: Repository<ClusterEntity>,
  access: ApplicationAccessService,
  plans: StepPlansService,
  copies: RealCopyService,
  space: InstanceSpaceService,
  encryption: EncryptionService,
  backups: BackupDataService,
  stops: OriginalStopCheckService,
];

export function wireRealDataCheck(
  ...[
    applications,
    clusters,
    access,
    plans,
    copies,
    space,
    encryption,
    backups,
    stops,
  ]: CheckParts
): RealDataCheckService {
  return new RealDataCheckService(
    clusters,
    access,
    plans,
    space,
    encryption,
    stops,
    new RealDataAccessService(
      applications,
      clusters,
      access,
      encryption,
      backups,
    ),
    new RealDataLookService(copies, backups),
  );
}
