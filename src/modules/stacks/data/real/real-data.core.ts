import { holdsPeople, isInside } from '../../core/real-data-held.core';
import { parseStorageQuantityToBytes } from '../../../../common/utils/storage-quantity.util';
import type { CarriedKey } from '../../core/copy-keys.core';
import type { DataKey, DataKeyUse } from '../../core/data-keys.core';
import type {
  CopyRefusal,
  SnapshotComponent,
  StackSnapshot,
} from '../../core/stack-snapshot.core';
import {
  InstanceData,
  StepPlan,
  databaseCalled,
  occasionIn,
} from '../instance-data.core';
import type { ChosenBackup } from '../restored/restored-data.service';
import {
  ForeseenStop,
  OriginalStop,
  StopAsked,
  holdsOriginal,
} from './original-stop.core';
import { type CopyNote } from '../../core/copy-notes.core';

/** A moment as it is written for people. */
export const momentLabel = (at: string): string =>
  new Date(at)
    .toISOString()
    .replace('T', ' ')
    .replace(/(\.000)?Z$/, ' UTC');

/** What a person has to say they know of data that is asked for by name: what comes along with it, or that it is no copy of one moment. */
export const HELD = ['messages', 'secrets', 'approximate'] as const;
export type Held = (typeof HELD)[number];

/** What each of those can bring about, in the words of every question about it. */
export const HELD_RISK: Record<Held, string> = {
  messages: 'whose work the copy may do again',
  secrets: 'which whoever may use the copy can read',
  approximate:
    'taken while it goes on using them and so not of one moment, which may not match its database',
};

/** With the original stopped, its files are all of one moment. */
export const riskOf = (held: Held, originalStops: boolean): string | null =>
  held === 'approximate' && originalStops ? null : HELD_RISK[held];

export const stopsOriginal = (body: unknown): boolean =>
  ((body as { stopOriginal?: unknown } | null | undefined)?.stopOriginal ??
    null) !== null;

export const DATA_USES = ['copy', 'empty'] as const;
export type DataUse = (typeof DATA_USES)[number];

/** Where copied data comes from: the original as it is now, or one of its backups. */
export const DATA_ORIGINS = ['live', 'backup'] as const;
export type DataOrigin = (typeof DATA_ORIGINS)[number];

/** Of one part of the stack: whether its data is copied, or it starts empty. */
export interface DataChoice {
  component: string;
  use: DataUse;
  /** Said with `copy`, where the data is one of these: that they know it is. Never recorded, so it is said every time. */
  confirm?: Held;
  /** Of data that is copied. Without it, the original as it is now. */
  from?: DataOrigin;
  /** A new backup, taken for this copy, in place of one that is there. */
  fresh?: boolean;
  /** Which backup. */
  artifactId?: string;
  /** The moment the backup is brought forward to. Without one, the data is as it was saved. */
  at?: string;
}

/** The same once the backup was found, so that nothing newer takes its place. */
export type RecordedChoice = DataChoice &
  Partial<Pick<ChosenBackup, 'destinationId' | 'takenAt'>>;

/** One there is to choose from. */
export interface OfferedBackup {
  artifactId: string;
  takenAt: string;
  /** What it takes where it is stored. */
  storedBytes: number | null;
  /** Whether it can be brought to a moment after it was taken. */
  moments: boolean;
}

/** Why no backup of it is offered. */
export const NO_BACKUPS = ['none', 'not_allowed', 'not_supported'] as const;
export interface NoBackups {
  code: (typeof NO_BACKUPS)[number];
  reason: string;
}

/** Why no new backup of it can be asked for. */
export const NO_NEW_BACKUP = [
  'not_protected',
  'no_destination',
  'unreachable',
  'not_allowed',
  'not_supported',
] as const;
export interface NoNewBackup {
  code: (typeof NO_NEW_BACKUP)[number];
  reason: string;
}

/** Null for data that is copied as it is now, or not at all. */
export const backupOf = (
  choice: RecordedChoice | undefined,
): ChosenBackup | null =>
  choice?.use === 'copy' && choice.from === 'backup' && choice.destinationId
    ? {
        artifactId: choice.artifactId,
        destinationId: choice.destinationId,
        takenAt: choice.takenAt,
        ...(choice.at ? { at: choice.at } : {}),
      }
    : null;

/** What a person asked, in so many words. It is never taken back, and never shown to somebody else as theirs. */
export interface RealDataRequest {
  /** Who asked, and with which key: both are looked at again when the copy begins. */
  by: string;
  keyId?: string;
  /** What was typed: the name of the stack the data comes from. */
  confirmation: string;
  at: string;
  /** What was wanted of the instance when it was asked. */
  generation: number;
  /** Of every part whose data could be copied, what was chosen or left to Flui. */
  databases?: RecordedChoice[];
  /** They said that data no step is declared as anonymizing may be used. */
  withoutAnonymization?: true;
  /** They said that a backup nobody can tell the size or the version of may be tried, over what is there. */
  uncheckedBackups?: true;
  /** They said that the original may be stopped for the last of it, and knew for how long. */
  stopOriginal?: StopAsked;
  /** The instance has a key of the original, for as long as it exists. */
  carriesKeys?: true;
  /** The keys whose old value the commands of this copy are given, once. */
  reencrypt?: Array<{ component: string; variable: string }>;
}

/** As it is asked, before it is known which generation it is of. */
export type AskedRealData = Omit<RealDataRequest, 'generation'>;

/** A check that passed on the copied data, before anything else read it. */
export interface CheckedBy {
  component: string;
  step: string;
}

/** How far the copy is. Written by the worker only. */
export interface RealDataState {
  generation: number;
  /**
   * `copying` until every database is filled, `preparing` until its steps are
   * over, and only `ready` lets anything of the instance run. `clearing` and
   * `cleared` when it could not be made ready: nothing of it stays.
   */
  state: 'copying' | 'preparing' | 'ready' | 'clearing' | 'cleared';
  /** The databases of the instance to fill. */
  databases: string[];
  copied: string[];
  /** Those whose settings are set once the last step is over: a step would have to work within them. */
  later?: string[];
  /** When the last one was filled. */
  at?: string;
  /** For each database, what checked it. One without is as it is in the original. */
  checked: Record<string, CheckedBy[]>;
  /** Why it is being taken away. */
  failure?: string;
  /** The databases of the instance that wait to be filled until the original is stopped. */
  awaiting?: string[];
  stop?: OriginalStop;
}

export interface AskedKey extends CarriedKey {
  use: DataKeyUse;
}

export interface ForeseenDatabase {
  name: string;
  engine: string;
  database: string;
  version: string | null;
  tables: number;
  bytes: number;
  neededBytes: number;
  roomBytes: number;
  /** The steps declared as anonymizing it, each with its check. */
  anonymizedBy: string[];
  /** Null when it is copied from the original as it is now, or from a backup still to be taken. */
  backup: { artifactId: string; takenAt: string; dataAt: string } | null;
}

/** Said of files to whoever approves that they are copied. */
export const NOT_RECOGNISED =
  'Flui does not recognise, so it does not know what is in them';

export interface ForeseenChoice extends Omit<RecordedChoice, 'confirm'> {
  engine: string;
  /** What has to be said to copy it, for one that starts empty until somebody does. */
  confirm: Held | null;
  /** It is copied only when the original may be stopped for it. */
  onlyStopped: boolean;
  /** Why it cannot be, now. The same whatever else is chosen. */
  stopRefused: string | null;
  /** What it can be copied from. */
  origins: DataOrigin[];
  backups: OfferedBackup[];
  /** Whether any backup of it can be brought to a moment after it was taken. */
  moments: boolean;
  /** Only where `backups` is empty. */
  noBackups?: NoBackups;
  /** Whether `fresh` can be asked for. */
  newBackup?: { possible: boolean } & Partial<NoNewBackup>;
}

export interface ForeseenRealData {
  /** Every part whose data can be copied, and whether it is. */
  choices: ForeseenChoice[];
  databases: ForeseenDatabase[];
  /** Components with data of their own that starts empty all the same. */
  startsEmpty: string[];
  keys: Array<DataKey & { use: DataKeyUse }>;
  /** Databases that would come out as they are in the original. */
  notAnonymized: string[];
  /** Databases whose backup may turn out not to fit once it is loaded. */
  uncheckedBackups: string[];
  /** The original stopped meanwhile, so that files and databases are of one moment. Null when it is not known. */
  stop: ForeseenStop | null;
  refused: CopyRefusal[];
  noted: CopyNote[];
}

/**
 * Which databases have a step declared as anonymizing them, and what it is. It
 * says so itself, runs only on copied data, has to succeed, and has its result
 * checked in that database. No other step counts, whatever it checks, nor one
 * that does not run because what it works on is not among what is copied.
 */
export function anonymizedBy(
  snapshot: Pick<StackSnapshot, 'components'>,
  plans: ReadonlyMap<string, StepPlan>,
  taken: readonly SnapshotComponent[],
): Map<string, CheckedBy[]> {
  const found = new Map<string, CheckedBy[]>();
  for (const component of snapshot.components) {
    for (const step of plans.get(component.applicationId)?.steps ?? []) {
      const { anonymizes, on, required, verify, sql } = step;
      const runs = occasionIn(step, component, snapshot, (c) =>
        taken.includes(c),
      );
      if (runs !== 'restored') continue;
      if (!anonymizes || !verify || required === false) continue;
      if (on.some((occasion) => occasion !== 'restored')) continue;
      const service = verify.service ?? sql?.service;
      const database = service && databaseCalled(service, component, snapshot);
      if (!database) continue;
      const by = found.get(database.applicationId) ?? [];
      by.push({ component: component.label, step: step.name });
      found.set(database.applicationId, by);
    }
  }
  return found;
}

export const reencryptsFor = (
  request: Pick<RealDataRequest, 'reencrypt'> | null | undefined,
  { label }: Pick<SnapshotComponent, 'label'>,
): string[] =>
  (request?.reencrypt ?? []).flatMap((k) =>
    k.component === label ? [k.variable] : [],
  );

const MIB = 1024 ** 2;
/** What a load writes besides the data: the log of its changes, of which the server keeps about this much. */
const LOG_BYTES = 1024 * MIB;
const SPARE_BYTES = 128 * MIB;

export const sizeLabel = (bytes: number): string =>
  bytes < 1024 * MIB
    ? `${Math.max(Math.ceil(bytes / MIB), 1)} MB`
    : `${(bytes / (1024 * MIB)).toFixed(1)} GB`;

export const roomNeeded = (bytes: number): number =>
  bytes + Math.min(bytes, LOG_BYTES) + SPARE_BYTES;

/** The biggest database that fits, so that both sides count the same way. */
export const mostThatFits = (volumeBytes: number): number => {
  const left = volumeBytes - SPARE_BYTES;
  return Math.max(Math.floor(Math.max(left / 2, left - LOG_BYTES)), 0);
};

export const whyNoRoom = (bytes: number, roomBytes: number): string | null =>
  bytes > mostThatFits(roomBytes)
    ? `${sizeLabel(bytes)} and needs a volume of at least ${sizeLabel(roomNeeded(bytes))} to be copied. The one of the copy has ${sizeLabel(roomBytes)}.`
    : null;

export const volumeBytesOf = (volumes?: Array<{ size?: string }>): number =>
  Math.max(
    0,
    ...(volumes ?? []).map((v) => parseStorageQuantityToBytes(v.size) ?? 0),
  );

/** Asked for and not there yet: only databases may run. */
export const isUnfinished = (
  data: Pick<InstanceData, 'real'> | null | undefined,
): boolean =>
  data?.real?.state === 'copying' || data?.real?.state === 'preparing';

export interface RealDataView {
  askedAt: string;
  /** Of every part whose data could be copied, whether it was asked for. */
  choices: Array<Omit<RecordedChoice, 'destinationId'>>;
  /** Null until it is copied. */
  copiedAt: string | null;
  state: RealDataState['state'] | 'waiting' | 'saved' | 'gone';
  /** Some of it is in what was saved, whatever runs now. */
  saved: boolean;
  databases: Array<{
    name: string;
    /** The steps declared as anonymizing it whose check passed. None: it counts as it is in the original. */
    checkedBy: CheckedBy[];
  }>;
  /** For some of what is in it, no step declared as anonymizing passed its check. */
  notAnonymized: boolean;
  /** Since when the original is stopped for this copy, and until when at the latest. */
  originalStopped: { since: string; until: string } | null;
}

/** Which one it became, once it was taken. */
const takenFor = (
  { component, fresh }: RecordedChoice,
  { generation }: RealDataRequest,
  data: InstanceData | null,
): Pick<RecordedChoice, 'artifactId' | 'takenAt'> => {
  const chosen =
    fresh && data?.fresh?.generation === generation
      ? data.fresh.of[component]?.chosen
      : undefined;
  return chosen
    ? { artifactId: chosen.artifactId, takenAt: chosen.takenAt }
    : {};
};

export function realDataView(
  request: RealDataRequest | null | undefined,
  data: InstanceData | null,
  nameOf: (id: string) => string,
): RealDataView | null {
  if (!request) return null;
  const real = data?.real;
  const current = real?.generation === request.generation;
  const inside = isInside(data);
  const saved = data?.saved?.real ?? data?.saving?.real;
  const { stop } = real ?? {};
  const shown = inside ? real : saved;
  const databases = (shown?.databases ?? []).map((id) => ({
    name: nameOf(id),
    checkedBy: shown.state === 'ready' ? (shown.checked[id] ?? []) : [],
  }));
  const kept = saved ? 'saved' : 'gone';
  const past = (data?.renewed ?? 0) < request.generation ? 'waiting' : kept;
  return {
    askedAt: request.at,
    choices: (request.databases ?? []).map(
      ({ destinationId: _, ...choice }) => ({
        ...choice,
        ...takenFor(choice, request, data),
      }),
    ),
    copiedAt: shown?.at ?? null,
    state: real && (current || inside) ? real.state : past,
    saved: !!saved,
    databases,
    notAnonymized: !!shown && holdsPeople(data),
    originalStopped: holdsOriginal(stop)
      ? { since: stop.at, until: stop.until }
      : null,
  };
}
