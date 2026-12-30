import type { ApplicationScaling } from '../../applications/interfaces/source-config.interface';
import type {
  InitStep,
  InitOccasion,
} from '../../applications/utils/application-init.util';
import type { StackInstanceVersion } from '../entities/stack-instance.entity';
import type {
  LastBackupAsked,
  LastBackupWork,
  LeavesAwake,
} from '../last-backup/last-backup.core';
import type { DefinitionsAsk } from './definitions/definitions.core';
import type { RealDataState } from './real/real-data.core';
import type { ChosenBackup } from './restored/chosen-backup.core';
import type {
  SavedVolume,
  SavingData,
  VolumeFacts,
} from './volume-copies.core';

/** One job on the data of an instance, written before the job exists. */
export interface DataRun {
  /** Names the job, so the same run is never two jobs. */
  id: string;
  /** `look` reads how much is on a volume, `restore` puts back what a `save` kept; `copy` brings in the data of the original; `definitions`, which is no job, how a broker is set up; `settings` what the original sets for its roles, once nothing else is done to a copy. */
  kind:
    | 'step'
    | 'verify'
    | 'look'
    | 'save'
    | 'restore'
    | 'copy'
    | 'definitions'
    | 'settings';
  /** The backup it loads, for a `copy` that is not of the original as it is now. */
  backup?: ChosenBackup;
  /** The space its job is in, when it is not the instance's own. */
  place?: string;
  /** A second job takes in what it sends, in the space of the instance. */
  receives?: true;
  /** What it copied has settings that are still to be set. */
  later?: true;
  /** It read everything once, and waits for the original to stop before it reads what changed. */
  waits?: true;
  /** The application of the instance the step belongs to, or the volume that is saved. */
  component: string;
  label: string;
  /** The name of the step, or that of the volume. */
  step: string;
  on: InitOccasion | null;
  digest: string | null;
  /** What was wanted of the instance when it began. */
  generation: number;
  state: 'starting' | 'running' | 'done' | 'failed';
  /** For a failure that is noted and stops nothing. */
  optional?: boolean;
  repeatable?: boolean;
  /** The version before kept running during it. */
  kept?: boolean;
  /** It ended before its program started, so it changed nothing. */
  untouched?: boolean;
  /** The data it ran on was that of the original, not prepared and checked yet. */
  raw?: true;
  /** What it was for is over: it is history. */
  closed?: boolean;
  startedAt: string;
  /** How often what it needs did not answer. */
  tries?: number;
  endedAt?: string;
  reason?: string;
  /** What it said of the whole volume it worked on. */
  volume?: VolumeFacts;
  /** The end of its output, without the secrets of the instance. */
  log?: string;
}

export interface StepPlan {
  digest: string;
  steps: InitStep[];
  /** Where the files of its steps are read. */
  source?: RepositoryAt;
  /** Why it has none, when there might have been some. */
  note?: string;
}

export interface RepositoryAt {
  owner: string;
  repo: string;
  commit: string;
}

/** Everything on the volumes of an instance, as it was at one moment with nothing of it running. */
export interface SavedData {
  at: string;
  volumes: SavedVolume[];
  /** About how long everything is stopped while it is put back. */
  minutes?: number;
  /** What ran on it, and the version each component's steps had been done for. */
  versions: StackInstanceVersion[];
  applied: Record<string, string>;
  /** How its brokers had been set up, which is on their volumes. */
  definitions: DataRun[];
  /** It holds data of the original. */
  real?: RealDataState;
}

/** Written before it is asked for, so that it is never taken twice. */
export interface FreshBackup {
  /** Written on the backup too, to find it again. */
  id: string;
  since: string;
  jobId?: string;
  /** It was not waited for any longer, and may still end by itself. */
  givenUp?: true;
  /** It is waited for a second time. */
  again?: true;
  /** Once it is in its storage. */
  chosen?: ChosenBackup;
}

/** What the originals say of themselves, asked once for each request, before anything is thrown away. */
export interface SaidByOriginals {
  generation: number;
  of: Record<string, { bytes: number; major: string | null }>;
}

/** What Flui did to the data of an instance. Only whoever holds the instance writes it. */
export interface InstanceData {
  started: 'empty' | 'restored';
  /** For each application, the image its data was last prepared for. */
  applied: Record<string, string>;
  plans: Record<string, StepPlan>;
  runs: DataRun[];
  /** The applications stopped for a step, with the release they ran: they start again after it. */
  paused: Record<string, string>;
  /** Those whose scheduled jobs do not start, until everything runs on its data again. */
  suspended?: string[];
  /** Since when each thing that has to go is still there, for the request it has to go for, and when it was last looked at. */
  waiting?: {
    generation: number;
    since: Record<string, string>;
    lookedAt: string;
  };
  /** How many copies each had, while it runs one. */
  copies: Record<string, { replicas: number; scaling?: ApplicationScaling }>;
  saved?: SavedData;
  saving?: SavingData;
  /** When its volumes were last looked at for a save: about how long that stops everything, and the applications with files that have more than a copy keeps. */
  measured?: { minutes: number; losing: string[] };
  /** The volumes still waiting for what was saved, by name: nothing runs before they have it. */
  restoring?: string[];
  /** The request the old data began to go for, by generation. It stays until the new is all there, whatever is asked meanwhile. */
  begun?: number;
  /** What did not move since all of it was stopped, for one request, and how often that began anew. */
  still?: { generation: number; of: Record<string, string>; rounds: number };
  /** The request for data of the original, by generation, that ended before any came to an instance that never had some. */
  neverCame?: number;
  /** The data of the original, once somebody asked for it. */
  real?: RealDataState;
  /** The new backups its data is to come from, for one request, by the name of the component. */
  fresh?: { generation: number; of: Record<string, FreshBackup> };
  said?: SaidByOriginals;
  /** What its databases wrote down before this may quote data as it is in the original: nobody is shown it. */
  linesFrom?: string;
  /** The last requests of each kind that were carried out, by generation. */
  savedFor?: number;
  renewed?: number;
  /** The backup made of its databases before it is removed, when one was wanted. */
  lastBackup?: LastBackupWork;
  /** It has not run whole yet, so nobody used what is in it. Left out when that is not certain. */
  neverReady?: true;
}

/** What people asked about the data. Written with the request, never by a worker. */
export interface DataWanted {
  /** Whether a last backup is made before it is removed, asked with its removal. */
  lastBackup?: LastBackupAsked;
  leaves?: LeavesAwake;
  /** When Flui first found something being done to it at its end. One before its end now is of an earlier one. */
  heldUpSince?: string;
  /** The generation somebody vouched for the data at. */
  checked?: number;
  save?: { generation: number; versions: StackInstanceVersion[] };
  /** Its brokers are set up as those of the original, for whoever asked. */
  definitions?: DefinitionsAsk;
  again?: {
    generation: number;
    from: 'empty' | 'saved' | 'real';
    /** What was wanted of its versions until then, for when this comes to nothing. */
    versionsBefore?: StackInstanceVersion[];
  };
}
