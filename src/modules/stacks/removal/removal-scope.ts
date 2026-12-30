import type { ApplicationEntity } from '../../applications/entities/application.entity';
import type { CatalogInstallEntity } from '../../catalog/entities/catalog-install.entity';
import type { HeldInstance } from '../repositories/stack-instances.repository';
import type { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import type {
  StackInstanceEntity,
  StackInstanceRemain,
} from '../entities/stack-instance.entity';

/** What one pass works on, read at its start. */
export interface RemovalScope {
  instance: StackInstanceEntity;
  cluster: ClusterEntity;
  /** The cluster was deleted or given up for lost: nothing there can be removed or read. */
  clusterGone: boolean;
  /** Every application it ever had, deleted ones included: they may have left something. */
  applications: ApplicationEntity[];
  installs: CatalogInstallEntity[];
  /** The same two, with those that cannot be shown to be its own: nothing of these is touched. */
  recorded: {
    applications: ApplicationEntity[];
    installs: CatalogInstallEntity[];
  };
}

export type Remain = StackInstanceRemain;

export const FINAL_BACKUP_PORT = 'STACK_INSTANCE_FINAL_BACKUP';

/** What the removal waits for. Blocked: nothing goes on until a person says what to do. */
export interface FinalBackupWait {
  reason: string;
  blocked: boolean;
}

/**
 * The last backup of an instance's data, when whoever asked for its removal
 * wanted one. Nothing is removed until it answers null, which it does for an
 * instance nobody asked a backup of.
 */
export interface FinalBackupPort {
  advance(
    scope: RemovalScope,
    held: HeldInstance,
  ): Promise<FinalBackupWait | null>;
}

/** The application is where the instance says: same row, same cluster, same space. */
export function isPlacedIn(
  { instance }: Pick<RemovalScope, 'instance'>,
  app: Pick<
    ApplicationEntity,
    'stackInstanceId' | 'clusterId' | 'k8sNamespace' | 'systemProtected'
  >,
): boolean {
  return (
    app.stackInstanceId === instance.id &&
    app.clusterId === instance.clusterId &&
    app.k8sNamespace === instance.namespace &&
    !app.systemProtected
  );
}

export function nameOf(app: {
  componentName?: string | null;
  name: string;
}): string {
  return app.componentName ?? app.name;
}
