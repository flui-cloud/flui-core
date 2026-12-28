import { AppUdpPort } from '../../../common/net/public-udp';
import type { StackInstanceDependencyChoice } from '../entities/stack-instance.entity';
import { ObjectName } from './copy-objects.core';
import type { CopyVariable, HeldBack } from './copy-variables.core';
import type { ChosenVersion } from './copy-versions.core';
import {
  CopyRefusal,
  SnapshotComponent,
  SnapshotShared,
} from './stack-snapshot.core';
import { type CopyNote } from './copy-notes.core';

/** Where a copy goes. A permanent one may go right next to its source. */
export interface CopyDestination {
  kind: 'instance' | 'clone';
  /** Ends every name of the copy. */
  code: string;
  namespace: string;
  clusterId: string;
  projectId: string;
  dependencyChoices?: StackInstanceDependencyChoice[] | null;
  /** The copy's address for each public address of the source, once known. */
  addresses?: Record<string, string>;
}

/** What is there already, the source included when the copy goes next to it. */
export interface DestinationWorld {
  /** Slugs of applications and installs, of the whole installation. */
  slugs: ReadonlySet<string>;
  /** `objectKey` of what is in the space the copy goes to. */
  objects: ReadonlySet<string>;
  /** Public addresses of the whole installation, `host/path`. */
  addresses: ReadonlySet<string>;
  udpPorts: Array<{ slug: string; udpPorts?: AppUdpPort[] | null }>;
  /** Applications the choices for the shared dependencies point at. */
  chosen: SharedTarget[];
}

export type SharedTarget = NonNullable<SnapshotShared['application']>;

/** What a person says of a value that stays with the source. */
export type CopyAnswer =
  /** `adds`: what the commit itself declares, so the source need not know it. Never set by whoever asks. */
  | { use: 'value'; value: string; adds?: true }
  /** The very one of the source. */
  | { use: 'source' }
  /** The copy does without the variable. */
  | { use: 'nothing' };

/** By component, then by variable. */
export type CopyAnswers = Record<string, Record<string, CopyAnswer>>;

export type PlannedVariable = CopyVariable & {
  /** `pending` has no value yet; `dropped` is not in the copy. */
  state: 'ready' | 'pending' | 'dropped';
  answer?: CopyAnswer;
};

export interface PlannedComponent {
  source: SnapshotComponent;
  slug: string;
  /** Its display name. A deploy finds an application by it, so a permanent copy has its own. */
  title: string;
  version: ChosenVersion | null;
  objects: ObjectName[];
  variables: PlannedVariable[];
  jobs: Array<{ name: string; resourceName: string }>;
  /** `host` is null until the copy's address is known. */
  addresses: Array<{ from: string; host: string | null; path: string }>;
}

export interface PlannedShared {
  name: string;
  application: SharedTarget | null;
  address: string | null;
}

export interface NeededValue {
  component: string;
  variable: string;
  why: HeldBack;
}

/** An address outside the stack that nobody has said yet the copy may use. */
export interface ToConfirm {
  component: string;
  /** `variable PARTNER_URL`, `start command`: what is not a variable is answered by this. */
  field: string;
  variable: string | null;
  /**
   * The copy cannot be made without an answer. A variable is left out instead,
   * and a scheduled job is copied switched off.
   */
  required: boolean;
}

export interface CopyRemap {
  destination: CopyDestination;
  components: PlannedComponent[];
  installs: Array<{
    id: string;
    name: string;
    label: string;
    slug: string;
    title: string;
  }>;
  shared: PlannedShared[];
  /** Drawn by Flui for this copy only. */
  generated: Array<{ component: string; variable: string }>;
  /** Only a person can give these; until then the copy is without them. */
  needed: NeededValue[];
  toConfirm: ToConfirm[];
  /** Taken from the source word for word, for whoever knows better than the rules. */
  copiedAsIs: Array<{ component: string; variable: string }>;
  /** Filled in as soon as the copy has the address they hold. */
  afterAddress: Array<{ component: string; variable: string }>;
  noted: CopyNote[];
  refused: CopyRefusal[];
  /** Names already taken: another code gives others. */
  clashes: string[];
  /** A key of the source goes into the copy, which then may not reach the internet. */
  carriesSourceKeys: boolean;
}
