import type { StackSnapshot } from '../../../core/stack-snapshot.core';
import type { CopyFacts } from '../copy-scripts.core';
import type { Held } from '../real-data.core';
import type { StepFiles } from '../../step-scripts.core';
import { type CopyNote } from '../../../core/copy-notes.core';

/** The running original, asked by its own tools and with its own variables. */
export interface EngineSource {
  /** Its output; throws when the command fails. */
  ask: (command: string[]) => Promise<string>;
  /** Its variables, as far as Flui can read them. */
  env: ReadonlyMap<string, string>;
  port: number;
  /** Where its volumes are. */
  folders?: string[];
  /** Does something with one of its ports, as this computer reaches it. */
  through?: <T>(
    port: number,
    work: (localPort: number) => Promise<T>,
  ) => Promise<T>;
  /** What it is part of. */
  stack?: Pick<StackSnapshot, 'components' | 'installs'>;
}

/** Who else would take memory from the server of the original while it is copied. */
export interface EngineNeighbours {
  /** The job, for want of another server. */
  job: boolean;
  /** The copy itself. */
  copy: boolean;
}

/** What the original said of itself, and what its copy needs because of it. */
export interface EngineFacts extends CopyFacts {
  /** For whoever asks for the copy, each about this original. */
  noted: CopyNote[];
  /** Variables of the job, besides where both sides are. */
  tells: Record<string, string>;
  /** What the job is expected to hold in memory, and the most it may. */
  memory: { requests: number; limits: number };
  /** The same on the disk of its server, where what it holds meanwhile is. */
  disk: { requests: number; limits: number };
  /** What it takes on the disk of the server of the copy. Not said by one that sees to it itself. */
  fills?: number;
  /** What it takes on its volume, for one that is copied as it lies there: no more than the original has. */
  takes?: number;
  /** The seconds it takes to read what changed since it was read once, for one that is read twice. */
  again?: number;
}

/** A datastore that is copied with tools of its own, and not with a dump. */
export interface EngineCopy {
  defaultPort: number;
  /** Its tools answer there and nowhere else, whichever port its service has first. */
  onlyThere?: true;
  /** A step of a flui.yaml can change what is in it and check it. */
  takesSteps?: true;
  /** What is copied are its volumes, by a job on each side and not by its own tools. */
  wholeVolumes?: true;
  /** Copied only with the original stopped for it, because what it holds is not known. */
  onlyStopped?: true;
  /** For an image without tools a job could use: the one it runs instead. */
  image?: string;
  /** Why it starts empty unless somebody asks for its data. */
  emptyBecause?: string;
  /** Whoever asks for its data says that they know it is this. */
  holds?: Held;
  /** What Flui signs in to it with, by the name it keeps it under outside of its variables. */
  keptAs?: string;
  /** Throws a `CopyRefused` when it cannot be copied. */
  look(source: EngineSource, near?: EngineNeighbours): Promise<EngineFacts>;
  /** What signs in to the copy, from its variables; null when they do not say. */
  signIn(
    env: ReadonlyMap<string, string>,
    original?: ReadonlyMap<string, string>,
  ): StepFiles | null;
  files: StepFiles;
  /** Why the job failed, in words for people; null when its output does not say. */
  whyNot(log: string): string | null;
  /** How much was copied, without a word of what. */
  howMuch(log: string): string;
}

/** Said to people as it is. */
export class CopyRefused extends Error {}

/** One of the lines a script says of itself. */
export const saidIn = (log: string, name: string): string | null =>
  new RegExp(`^FLUI_COPY_${name}=(.*)$`, 'm').exec(log)?.[1].trim() ?? null;

export const REFUSE = 'refuse() { echo "FLUI_COPY_REFUSED=$1"; exit 4; }';

const MIB = 1024 ** 2;
/** Below this a server is about to stop something, so the job goes first. */
export const LEAST_FREE_BYTES = 256 * MIB;
/** On top, to begin with. */
export const FREE_TO_BEGIN_BYTES = LEAST_FREE_BYTES + 128 * MIB;

/** What may be written there. A server whose disk is nearly full takes applications away. */
export const DISK =
  'disk() { df -Pk "$1" | awk \'NR == 2 { printf "%.0f", ($4 - $2 / 10) * 1024 }\'; }';

/**
 * Of the server the script runs on, where what it takes is taken from others.
 * When a server runs out all the same, the job is what it stops.
 */
export const ITS_SERVER = [
  'echo 1000 2> /dev/null > /proc/self/oom_score_adj || true',
  `free() { awk '/^MemAvailable:/ { printf "%.0f", $2 * 1024 }' /proc/meminfo; }`,
  `short() { [ "$(free)" -lt ${LEAST_FREE_BYTES} ]; }`,
  DISK,
];

export const SERVER_FULL =
  'The server it was copied on was running out of memory, so the copy gave way. Free some memory there, or add a server, then ask again.';
export const ITS_SERVER_FULL =
  'The server of the original was running out of memory while it was read, so the copy gave way. Free some memory there, or add a server, then ask again.';
export const DISK_FULL =
  'The server it is copied on has no room on its disk for what the copy holds meanwhile. Free some there, then ask again.';

/** The answers in order, only a few of them waited for at once. */
export async function aFewAtATime<T, R>(
  all: readonly T[],
  ask: (one: T) => Promise<R>,
): Promise<R[]> {
  const found: R[] = [];
  for (let at = 0; at < all.length; at += 10) {
    found.push(...(await Promise.all(all.slice(at, at + 10).map(ask))));
  }
  return found;
}

export const counted = (n: number, what: string): string =>
  `${n.toLocaleString('en-US')} ${what}${n === 1 ? '' : 's'}`;
export const diskOfCopyFull = (needed: string, free: string): string =>
  `The server the copy runs on has no room on its disk for what is copied: it may take ${needed}, and ${free} can be used there. Free some there, then ask again.`;
