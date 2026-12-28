import {
  ClusterEntity,
  isControlClusterType,
} from '../entities/cluster.entity';
import { RETIRED_CLUSTER_STATUSES } from './live-control-cluster.util';
import { ApplicationEntity } from '../../../applications/entities/application.entity';
import { ApplicationStatus } from '../../../applications/enums/application-status.enum';
import { ApplicationKind } from '../../../applications/enums/application-kind.enum';
import { isPlatformOwned } from '../../../applications/constants/app-provenance';
import { RebuildPlan } from '../interfaces/cluster-rebuild.interface';

export function isControl(cluster: ClusterEntity): boolean {
  return isControlClusterType(cluster.clusterType);
}

/** Somebody said it is gone: the restore's retire step, a delete, or a rebuild. */
export function isRetired(cluster: ClusterEntity): boolean {
  return (
    !!cluster.deletedAt || RETIRED_CLUSTER_STATUSES.includes(cluster.status)
  );
}

export function isPlatformComponent(app: ApplicationEntity): boolean {
  return isPlatformOwned(app) || app.kind === ApplicationKind.SYSTEM;
}

export function isDeletedApp(app: ApplicationEntity): boolean {
  return !!app.deletedAt || app.status === ApplicationStatus.DELETED;
}

/** Made for a temporary instance, which stays recorded on the cluster it was opened on. */
export function isTemporary(app: ApplicationEntity): boolean {
  return !!app.stackInstanceId && !isDeletedApp(app);
}

export function isRebuildable(app: ApplicationEntity): boolean {
  return !isPlatformComponent(app) && !isDeletedApp(app) && !isTemporary(app);
}

export function parseCpuMillis(value?: string): number {
  if (!value) return 0;
  return value.endsWith('m')
    ? Number.parseInt(value, 10)
    : Math.round(Number.parseFloat(value) * 1000);
}

export function parseMemoryMi(value?: string): number {
  if (!value) return 0;
  const m = /^(\d+(?:\.\d+)?)(Ki|Mi|Gi|Ti)?$/.exec(value.trim());
  if (!m) return 0;
  const n = Number.parseFloat(m[1]);
  switch (m[2]) {
    case 'Ki':
      return Math.round(n / 1024);
    case 'Gi':
      return Math.round(n * 1024);
    case 'Ti':
      return Math.round(n * 1024 * 1024);
    default:
      return Math.round(n);
  }
}

/** What stops a rebuild: every refusal, less the capacity one when the person passed force. */
export function blockingRefusals(
  plan: Pick<RebuildPlan, 'refusals' | 'capacityRefusal'>,
  force = false,
): string[] {
  if (!force || !plan.capacityRefusal) return plan.refusals;
  return plan.refusals.filter((refusal) => refusal !== plan.capacityRefusal);
}
