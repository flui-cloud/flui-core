import { ApplicationAccessService } from '../../applications/services/application-access.service';
import { StackInstancesService } from '../executor/stack-instances.service';
import { InstanceWorkRepository } from '../repositories/instance-work.repository';
import { InstanceRoutesService } from '../addresses/instance-routes.service';
import { DefinitionsService } from '../data/definitions/definitions.service';
import { RealDataCheckService } from '../data/real/real-data-check.service';
import { LastBackupPlanService } from '../last-backup/last-backup-plan.service';
import { PreviewLeavingService } from '../last-backup/preview-leaving.service';
import { PreviewPlaceService } from '../previews/preview-place.service';
import { PreviewVersionsService } from '../previews/preview-versions.service';
import { InstanceRemovalPreviewService } from '../removal/instance-removal-preview.service';
import { InstanceRemovalService } from '../removal/instance-removal.service';
import { StackInstancesRepository } from '../repositories/stack-instances.repository';
import { InstanceSettingsService } from '../services/instance-settings.service';
import { StackCopyService } from '../services/stack-copy.service';
import { StackInstanceAdmissionService } from '../services/stack-instance-admission.service';
import { InstanceSleepService } from '../sleep/instance-sleep.service';
import { InstancePlansService } from '../services/instance-plans.service';
import { ShownInstancesService } from '../services/shown-instances.service';
import { StackInstanceRequestsService } from '../services/stack-instance-requests.service';
import { StacksService } from '../services/stacks.service';

type InstanceRequestsParts = [
  instances: StackInstancesService,
  work: InstanceWorkRepository,
  stacks: StacksService,
  copies: StackCopyService,
  routes: InstanceRoutesService,
  admission: StackInstanceAdmissionService,
  access: ApplicationAccessService,
  previews: InstanceRemovalPreviewService,
  removal: InstanceRemovalService,
  sleeping: InstanceSleepService,
  rows: never,
  applications: never,
  pullRequests: PreviewVersionsService,
  realData: RealDataCheckService,
  data: StackInstancesRepository,
  definitions: DefinitionsService,
  settings: InstanceSettingsService,
  lastBackups: LastBackupPlanService,
  leaving: PreviewLeavingService,
  places?: Pick<PreviewPlaceService, 'assertReady'>,
];

/** What is asked of temporary instances, put together over what a test hands in. */
export function wireInstanceRequests(
  ...[
    instances,
    work,
    stacks,
    copies,
    routes,
    admission,
    access,
    previews,
    removal,
    sleeping,
    rows,
    applications,
    pullRequests,
    realData,
    data,
    definitions,
    settings,
    lastBackups,
    leaving,
    places = { assertReady: async () => ({}) as never },
  ]: InstanceRequestsParts
): StackInstanceRequestsService {
  const show = new ShownInstancesService(
    routes,
    admission,
    rows,
    applications,
    data,
  );
  return new StackInstanceRequestsService(
    instances,
    stacks,
    access,
    previews,
    removal,
    sleeping,
    rows,
    applications,
    pullRequests,
    lastBackups,
    leaving,
    new InstancePlansService(
      work,
      stacks,
      copies,
      admission,
      access,
      pullRequests,
      realData,
      definitions,
      settings,
      show,
      places as PreviewPlaceService,
    ),
    show,
  );
}
