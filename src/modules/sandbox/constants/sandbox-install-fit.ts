import { parseStorageQuantityToBytes } from '../../../common/utils/storage-quantity.util';
import { parseCpuMillis } from '../../infrastructure/clusters/utils/rebuild-scope.util';

/**
 * Whether a catalog install fits a guest's trial space, answered before it
 * starts and in the guest's terms.
 *
 * The quota and the LimitRange stay the only limits: this reads the same
 * numbers and says ahead of time what Kubernetes would otherwise say halfway
 * through an install, in a sentence about API objects. CPU and memory are
 * shrunk to the room left when the stack deploys, so they refuse here only when
 * that room is gone, or smaller than the memory the app itself says it needs.
 */

export const SANDBOX_DOES_NOT_FIT_CODE = 'SANDBOX_DOES_NOT_FIT';
export const SANDBOX_TRIAL_FULL_CODE = 'SANDBOX_TRIAL_FULL';

/** The machines under the trial are full: nothing the guest removes makes room, and it passes. */
export function trialFullMessage(name: string): string {
  return `The trial has no room for ${name} right now: the machines it runs on are full. Try again in a while.`;
}

/** What one install will ask of the space. */
export interface TrialInstallNeed {
  name: string;
  volumes: Array<{ name: string; size: string }>;
  /** Copies started at install, poolers included. */
  copies: number;
  /** Memory the app says it needs, summed over its copies: the least it can run in. */
  memoryFloor: number;
}

export interface TrialRoomAmount {
  hard: string;
  /** Null when the space's quota could not be read. */
  used: string | null;
}

/** The guest's space: every key the quota holds, and the largest volume the trial allows. */
export interface TrialRoom {
  cpuRequest: TrialRoomAmount;
  cpuLimit: TrialRoomAmount;
  memoryRequest: TrialRoomAmount;
  memoryLimit: TrialRoomAmount;
  storage: TrialRoomAmount;
  pods: TrialRoomAmount;
  volumes: TrialRoomAmount;
  volumeMax: string;
}

const MI = 1024 * 1024;
const GI = 1024 * MI;
const MAKE_ROOM = 'Remove an application you no longer need to make room.';
const ELSEWHERE = 'It runs on your own Flui installation.';

export function sizeOf(bytes: number): string {
  if (bytes >= GI) {
    const gi = bytes / GI;
    return `${Number.isInteger(gi) ? gi : gi.toFixed(1)} GiB`;
  }
  return `${Math.max(1, Math.round(bytes / MI))} MiB`;
}

const cpuOf = (millis: number) =>
  millis >= 1000 && millis % 1000 === 0
    ? `${millis / 1000} CPU`
    : `${millis}m CPU`;

interface Measured {
  hard: number;
  used: number | null;
}

function measure(
  amount: TrialRoomAmount,
  parse: (v: string) => number,
): Measured {
  return {
    hard: parse(amount.hard),
    used: amount.used === null ? null : parse(amount.used),
  };
}

const bytes = (v: string) => parseStorageQuantityToBytes(v);
const count = (v: string) => Number.parseInt(v, 10) || 0;

/** Over the whole space even when empty: no removal makes room, so none is suggested. */
function neverFits(
  need: number,
  space: Measured,
  say: (n: string, hard: string) => string,
  format: (n: number) => string,
): string | null {
  return need > space.hard ? say(format(need), format(space.hard)) : null;
}

function leftFor(
  need: number,
  space: Measured,
  say: (n: string, left: string, hard: string) => string,
  format: (n: number) => string,
): string | null {
  if (space.used === null) return null;
  const left = Math.max(0, space.hard - space.used);
  return need > left
    ? say(format(need), format(left), format(space.hard))
    : null;
}

/** The sentence that refuses the install, or null when it fits. */
export function trialFitRefusal(
  need: TrialInstallNeed,
  room: TrialRoom,
): string | null {
  const name = need.name;
  const volumeMax = bytes(room.volumeMax);
  const biggest = need.volumes
    .map((v) => ({ ...v, bytes: bytes(v.size) }))
    .sort((a, b) => b.bytes - a.bytes)[0];
  if (biggest && volumeMax > 0 && biggest.bytes > volumeMax) {
    return `${name} needs a ${sizeOf(biggest.bytes)} volume, and a volume in the trial holds at most ${sizeOf(volumeMax)}, so it cannot be installed here. ${ELSEWHERE}`;
  }

  const storage = measure(room.storage, bytes);
  const disk = need.volumes.reduce((total, v) => total + bytes(v.size), 0);
  const memory = measure(room.memoryLimit, bytes);
  const volumes = measure(room.volumes, count);
  const pods = measure(room.pods, count);

  const refusal =
    neverFits(
      disk,
      storage,
      (n, hard) =>
        `${name} needs ${n} of storage, and the trial allows ${hard} in all, so it cannot be installed here. ${ELSEWHERE}`,
      sizeOf,
    ) ??
    neverFits(
      need.memoryFloor,
      memory,
      (n, hard) =>
        `${name} needs at least ${n} of memory, and the trial allows ${hard} in all, so it cannot be installed here. ${ELSEWHERE}`,
      sizeOf,
    ) ??
    leftFor(
      disk,
      storage,
      (n, left, hard) =>
        `${name} needs ${n} of storage, and your trial space has ${left} left of ${hard}. ${MAKE_ROOM}`,
      sizeOf,
    ) ??
    leftFor(
      need.volumes.length,
      volumes,
      (n, left, hard) =>
        `${name} needs ${n} volume${n === '1' ? '' : 's'}, and your trial space has room for ${left} more of ${hard}. ${MAKE_ROOM}`,
      String,
    ) ??
    leftFor(
      need.copies,
      pods,
      (n, left, hard) =>
        `${name} starts ${n} cop${n === '1' ? 'y' : 'ies'}, and your trial space has room for ${left} more of ${hard}. ${MAKE_ROOM}`,
      String,
    ) ??
    leftFor(
      need.memoryFloor,
      memory,
      (n, left, hard) =>
        `${name} needs at least ${n} of memory, and your trial space has ${left} left of ${hard}. ${MAKE_ROOM}`,
      sizeOf,
    );
  return refusal ?? exhausted(need, room);
}

/** A dimension the quota would refuse even the smallest share of. */
function exhausted(need: TrialInstallNeed, room: TrialRoom): string | null {
  const copies = Math.max(1, need.copies);
  const dims: Array<{
    amount: TrialRoomAmount;
    parse: (v: string) => number;
    floor: number;
    say: string;
    format: (n: number) => string;
  }> = [
    {
      amount: room.memoryRequest,
      parse: bytes,
      floor: MI,
      say: 'memory your trial space guarantees',
      format: sizeOf,
    },
    {
      amount: room.cpuRequest,
      parse: parseCpuMillis,
      floor: 1,
      say: 'CPU your trial space guarantees',
      format: cpuOf,
    },
    {
      amount: room.cpuLimit,
      parse: parseCpuMillis,
      floor: 1,
      say: 'CPU your trial space allows',
      format: cpuOf,
    },
  ];
  for (const dim of dims) {
    const space = measure(dim.amount, dim.parse);
    if (space.used === null) continue;
    if (space.hard - space.used < dim.floor * copies) {
      return `Your applications already hold all the ${dim.say} (${dim.format(space.hard)}), so ${need.name} would not start. ${MAKE_ROOM}`;
    }
  }
  return null;
}
