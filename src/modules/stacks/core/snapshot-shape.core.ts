import type { AppEndpointEntity } from '../../dns/entities/app-endpoint.entity';
import type { AppRevisionEntity } from '../../applications/entities/app-revision.entity';
import type { ApplicationEntity } from '../../applications/entities/application.entity';
import type { ScheduledJobEntity } from '../../applications/entities/scheduled-job.entity';
import { RestoredInstall } from '../../catalog/utils/restored-manifest.util';
import { ContainerImage } from '../../applications/utils/image-digest.util';
import type { ApplicationServiceEntity } from '../../attached-services/entities/application-service.entity';
import type { CatalogInstallEntity } from '../../catalog/entities/catalog-install.entity';
import type { StackInstanceEntity } from '../entities/stack-instance.entity';
import type {
  SharedDependencyOnCopy,
  StackEntity,
} from '../entities/stack.entity';
import { CopyText, CopyTree } from './copy-text.core';
import { CopyVariable } from './copy-variables.core';
import { SourceNames } from './source-names.core';

/** One thing that cannot be copied, in words for whoever asked. Never a value. */
export interface CopyRefusal {
  component: string;
  /** Where it is: `variable DATABASE_URL`, `start command`. Null: the component itself. */
  field: string | null;
  reason: string;
}

export interface SnapshotJob {
  name: string;
  schedule: string;
  command: CopyText;
  timezone: string | null;
  concurrencyPolicy: string;
  enabled: boolean;
  origin: string;
}

export interface SnapshotAddress {
  host: string;
  path: string;
  type: string;
  certChallenge: string;
  hostnameMode: string;
  port: number;
  gateway: CopyTree;
}

/** One application of the stack; a composed install has one for each part. */
export interface SnapshotComponent {
  applicationId: string;
  /** Its name in every copy; the copy's slug is made of it. */
  name: string;
  /** What the stack calls it. */
  label: string;
  /** Its display name. */
  title: string;
  slug: string;
  namespace: string;
  clusterId: string;
  install: string | null;
  part: string | null;
  attachedTo: { applicationId: string; service: string } | null;
  image: {
    ref: string | null;
    /** Null: not known, so it cannot be run again as it is. */
    digest: string | null;
    containers: ContainerImage[];
    buildId: string | null;
    commitSha: string | null;
    registryHost: string | null;
  };
  /** `RevisionConfiguration`, without its variables and what only fits the source. */
  configuration: CopyTree;
  variables: CopyVariable[];
  jobs: SnapshotJob[];
  addresses: SnapshotAddress[];
  /** Commands and files that hold an address outside the stack, as `settingAt` calls them. */
  outside: string[];
  pooler: { mode: string; replicas: number } | null;
  /** True when the source keeps several copies of this database in step. */
  highlyAvailable: boolean;
  /** True when it scaled on a queue, which only the source is connected to. */
  scaledOnQueue: boolean;
}

export interface SnapshotInstall {
  id: string;
  name: string;
  label: string;
  title: string;
  slug: string;
  definition: {
    id: string;
    slug: string;
    version: string;
    /** Of a database restored alone, only its part. What somebody wrote in it as a secret is left out. */
    manifest: CopyTree;
  };
  /** What it takes of the definition, when it was made to receive a backup. */
  restored?: RestoredInstall;
  options: Record<string, boolean>;
  authMode: string | null;
  exposure: string | null;
  /** Names of what was asked when it was installed; the answers are variables. */
  inputs: string[];
  applicationIds: string[];
}

export interface SnapshotShared {
  name: string;
  onCopy: SharedDependencyOnCopy;
  address: string | null;
  application: {
    id: string;
    name: string;
    slug: string;
    namespace: string;
    clusterId: string;
    /** Its own first; none when it serves none. */
    ports: number[];
    /** True for one that goes away by itself. */
    temporary: boolean;
  } | null;
}

/** All it takes to make a stack again somewhere else, without one of its secrets. */
export interface StackSnapshot {
  version: 1;
  takenAt: string;
  source: {
    stackId: string;
    name: string;
    slug: string;
    projectId: string;
    clusterId: string;
    instanceId: string | null;
  };
  components: SnapshotComponent[];
  installs: SnapshotInstall[];
  shared: SnapshotShared[];
  refused: CopyRefusal[];
  /** Every way the source can be named, what cannot be copied included. */
  names: SourceNames;
  /** The same for two snapshots of the same thing. */
  fingerprint: string;
}

export interface SnapshotRows {
  stack: StackEntity;
  instance: StackInstanceEntity | null;
  apps: ApplicationEntity[];
  /** With their definition. */
  installs: CatalogInstallEntity[];
  attached: ApplicationServiceEntity[];
  /** The current revision of each application. */
  revisions: AppRevisionEntity[];
  jobs: ScheduledJobEntity[];
  endpoints: AppEndpointEntity[];
  sharedApps: ApplicationEntity[];
}
