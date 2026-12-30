import type { Repository } from 'typeorm';
import type { ApplicationEntity } from '../../applications/entities/application.entity';
import type { ApplicationAccessService } from '../../applications/services/application-access.service';
import type { EncryptionService } from '../../shared/encryption/services/encryption.service';
import type { DefinitionsService } from '../data/definitions/definitions.service';
import type { InstanceDataService } from '../data/instance-data.service';
import type { StepPlansService } from '../data/step-plans.service';
import type { RealDataCheckService } from '../data/real/real-data-check.service';
import type { CopyComponentsService } from '../executor/copy-components.service';
import type { CopyRowsService } from '../executor/copy-rows.service';
import type { InstanceAttemptsService } from '../executor/instance-attempts.service';
import { InstanceCreationService } from '../executor/instance-creation.service';
import { InstanceExecutorService } from '../executor/instance-executor.service';
import { InstanceMakingService } from '../executor/instance-making.service';
import type {
  InstanceAddressesPort,
  InstanceRemovalPort,
} from '../executor/instance-ports';
import type { InstanceQueue } from '../executor/instance-queue.service';
import { InstanceTargetsService } from '../executor/instance-targets.service';
import { InstanceViewsService } from '../executor/instance-views.service';
import { StackInstancesService } from '../executor/stack-instances.service';
import type { LastBackupRequestsService } from '../last-backup/last-backup-requests.service';
import type { PreviewLeavingService } from '../last-backup/preview-leaving.service';
import type { InstanceWorkRepository } from '../repositories/instance-work.repository';
import type { StackInstancesRepository } from '../repositories/stack-instances.repository';
import type { InstanceDiskService } from '../services/instance-disk.service';
import type { InstanceSettingsService } from '../services/instance-settings.service';
import type { InstanceSpaceService } from '../services/instance-space.service';
import type { StackCopyReader } from '../services/stack-copy-reader.service';
import type { StackCopyService } from '../services/stack-copy.service';
import type { StackInstanceAdmissionService } from '../services/stack-instance-admission.service';
import type { InstanceSleeperService } from '../sleep/instance-sleeper.service';

type InstancesParts = [
  instances: StackInstancesRepository,
  work: InstanceWorkRepository,
  admission: StackInstanceAdmissionService,
  copies: StackCopyService,
  reader: StackCopyReader,
  access: ApplicationAccessService,
  attempts: InstanceAttemptsService,
  encryption: EncryptionService,
  queue: InstanceQueue,
  realData: RealDataCheckService,
  applications: Repository<ApplicationEntity>,
  definitions: DefinitionsService,
  settings: InstanceSettingsService,
  lastBackups: LastBackupRequestsService,
  plans: StepPlansService,
];

/** The service of temporary instances with what it is made of, over the parts given. */
export function wireStackInstances(
  ...parts: InstancesParts
): StackInstancesService {
  const [
    instances,
    work,
    admission,
    copies,
    reader,
    access,
    attempts,
    encryption,
    queue,
    realData,
    applications,
    definitions,
    settings,
    lastBackups,
    plans,
  ] = parts;
  return new StackInstancesService(
    instances,
    work,
    admission,
    copies,
    reader,
    access,
    queue,
    realData,
    applications,
    lastBackups,
    new InstanceCreationService(
      work,
      admission,
      copies,
      access,
      encryption,
      realData,
      applications,
      definitions,
      settings,
    ),
    new InstanceViewsService(instances, attempts, copies, access, applications),
    new InstanceTargetsService(instances, copies, encryption, applications),
    plans,
  );
}

type ExecutorParts = [
  instances: StackInstancesRepository,
  attempts: InstanceAttemptsService,
  copies: StackCopyService,
  rows: CopyRowsService,
  components: CopyComponentsService,
  data: InstanceDataService,
  space: InstanceSpaceService,
  disk: InstanceDiskService,
  encryption: EncryptionService,
  sleeper: InstanceSleeperService,
  leaving: PreviewLeavingService,
  removal?: InstanceRemovalPort,
  addresses?: InstanceAddressesPort,
];

export function wireInstanceExecutor(
  ...parts: ExecutorParts
): InstanceExecutorService {
  const [
    instances,
    attempts,
    copies,
    rows,
    components,
    data,
    space,
    disk,
    encryption,
    sleeper,
    leaving,
    removal,
    addresses,
  ] = parts;
  return new InstanceExecutorService(
    instances,
    attempts,
    copies,
    rows,
    new InstanceMakingService(instances, copies, rows, data, space, addresses),
    components,
    data,
    disk,
    encryption,
    sleeper,
    leaving,
    removal,
    addresses,
  );
}
