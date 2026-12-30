import type { ApplicationEntity } from '../../applications/entities/application.entity';
import { ApplicationStatus } from '../../applications/enums/application-status.enum';
import {
  AreaQuota,
  Footprint,
  StackMember,
  copiesOf,
  podOf,
  poolerOf,
} from '../../applications/utils/guest-area-fit';
import { parseStorageQuantityToBytes } from '../../../common/utils/storage-quantity.util';
import type { InstanceLimits } from './instance-limits.core';
import type { StackInstanceEntity } from '../entities/stack-instance.entity';
import { StackInstanceState, isWanted } from './stack-instance-state.core';

/** What the manifests give a container that declares nothing, and no maximum. */
const AS_RENDERED: AreaQuota = {
  cpuRequest: '0',
  cpuLimit: '0',
  memoryRequest: '0',
  memoryLimit: '0',
  defaultContainerCpu: '500m',
  defaultContainerMemory: '256Mi',
  defaultContainerCpuRequest: '100m',
  defaultContainerMemoryRequest: '128Mi',
  maxContainerCpu: '1000000',
  maxContainerMemory: '1024Ti',
};
const MI = 1024 * 1024;
const DEFAULT_VOLUME = '1Gi';

export type NeedMember = StackMember &
  Partial<Pick<ApplicationEntity, 'volumes' | 'workloadKind'>>;

export interface InstanceNeed {
  /** What its containers are guaranteed: what they hold on the cluster once they run. */
  cpuMillicores: number;
  memoryMi: number;
  /** The most memory they may reach, which is what has to be free to begin with. */
  peakMemoryMi: number;
  /** The ceilings of every copy autoscaling may start. */
  mostCpuMillicores: number;
  mostMemoryMi: number;
  storageMi: number;
}

export interface Room {
  cpu: number;
  memory: number;
}

/** CPU in millicores and memory in Mi, as the cluster reports them. */
export interface ClusterRoom {
  total: Room;
  used: Room & {
    byNamespace?: Record<string, Room>;
    /** What has not started yet, by space. In none of the other figures. */
    waiting?: Record<string, Room>;
  };
}

export interface HeldRoom {
  id: string;
  namespace: string;
  reserved: { cpuMillicores: number; memoryMi: number } | null;
}

/** While it is in one of these, what an instance reserved is not all running yet. */
export const HOLDS_ROOM: StackInstanceState[] = [
  StackInstanceState.REQUESTED,
  StackInstanceState.PREPARING,
];

/**
 * How long after its worker went silent an instance keeps what it reserved.
 * Twice the longest a component may take to install (15 minutes), and a worker
 * renews its hold many times in that while: a slow one never gets here, and one
 * that comes back has its room held again from its next renewal.
 */
export const SILENT_WORKER_MS = 30 * 60_000;

/** What an instance of these applications takes. */
export function needOf(members: NeedMember[]): InstanceNeed {
  const add = (of: (member: NeedMember) => number) =>
    Math.ceil(members.reduce((total, member) => total + of(member), 0));
  const both =
    (key: keyof Footprint, copies: (m: NeedMember) => number) =>
    (member: NeedMember) =>
      podOf(member, AS_RENDERED)[key] * copies(member) + poolerOf(member)[key];
  const now = (member: NeedMember) => Math.max(1, member.replicas ?? 1);
  return {
    cpuMillicores: add(both('cpuRequest', now)),
    memoryMi: Math.ceil(add(both('memoryRequest', now)) / MI),
    peakMemoryMi: Math.ceil(add(both('memoryLimit', now)) / MI),
    mostCpuMillicores: add(both('cpuLimit', copiesOf)),
    mostMemoryMi: Math.ceil(add(both('memoryLimit', copiesOf)) / MI),
    storageMi: Math.ceil(add(declaredStorage) / MI),
  };
}

/** The size its volumes declare. A StatefulSet has a set of them for each copy. */
export function declaredStorage(member: NeedMember): number {
  const sets =
    member.workloadKind === 'StatefulSet'
      ? Math.max(1, member.replicas ?? 1)
      : 1;
  return (
    sets *
    (member.volumes ?? []).reduce(
      (total, v) =>
        total + parseStorageQuantityToBytes(v.size ?? DEFAULT_VOLUME),
      0,
    )
  );
}

/**
 * What instances still being prepared reserved and is not in the cluster's
 * figures yet: the part already running is there, and counting it here too
 * would take it twice.
 */
export function outstanding(
  held: HeldRoom[],
  byNamespace: Record<string, Room> | undefined,
  exceptInstance?: string,
): Room {
  const room = { cpu: 0, memory: 0 };
  for (const { id, namespace, reserved } of held) {
    if (id === exceptInstance || !reserved) continue;
    const running = byNamespace?.[namespace];
    room.cpu += Math.max(0, reserved.cpuMillicores - (running?.cpu ?? 0));
    room.memory += Math.max(0, reserved.memoryMi - (running?.memory ?? 0));
  }
  return room;
}

/** What waits to start and nobody reserved: that of an instance is in what it holds. */
export function waitingApart(
  waiting: Record<string, Room> | undefined,
  held: HeldRoom[],
): Room {
  const reserved = new Set(
    held.filter((h) => h.reserved).map((h) => h.namespace),
  );
  const room = { cpu: 0, memory: 0 };
  for (const [namespace, own] of Object.entries(waiting ?? {})) {
    if (reserved.has(namespace)) continue;
    room.cpu += own.cpu;
    room.memory += own.memory;
  }
  return room;
}

/**
 * Whether the instance waits for a server with room, which whoever shows it
 * has to say instead of "ready" or "preparing". `applications` are the live
 * ones it has.
 */
export function waitsForRoom(
  { state, reserved }: Pick<StackInstanceEntity, 'state' | 'reserved'>,
  applications: Pick<ApplicationEntity, 'status'>[],
): boolean {
  if (!isWanted(state)) return false;
  if (
    applications.some((a) => a.status === ApplicationStatus.WAITING_FOR_ROOM)
  ) {
    return true;
  }
  return (
    HOLDS_ROOM.includes(state) &&
    applications.length === 0 &&
    reserved?.onNewServer === true
  );
}

/** The tenth of a cluster no new application is given. */
export const usable = (total: number) => Math.floor(total * 0.9);

/**
 * `placement` is what scaling said when the free total was not enough: that a
 * node has the room anyway, which only holds if nobody reserved it.
 */
export function hasRoom(
  { total, used }: ClusterRoom,
  held: Room,
  need: Pick<InstanceNeed, 'cpuMillicores' | 'peakMemoryMi'>,
  placement: 'fits' | null = null,
): boolean {
  const fits = (part: (total: number) => number) =>
    part(total.cpu) - used.cpu - held.cpu >= need.cpuMillicores &&
    part(total.memory) - used.memory - held.memory >= need.peakMemoryMi;
  return fits(usable) || (placement === 'fits' && fits((whole) => whole));
}

const gi = (mi: number) =>
  mi >= 1024 ? `${Math.round((mi / 1024) * 10) / 10}Gi` : `${mi}Mi`;

/** The first limit an instance of this size passes, in words. */
export function tooLarge(
  need: InstanceNeed,
  limits: Pick<InstanceLimits, 'cpuMillicores' | 'memoryMi' | 'storageMi'>,
): string | null {
  if (need.mostCpuMillicores > limits.cpuMillicores) {
    return `it may use up to ${need.mostCpuMillicores}m of CPU, and a temporary instance is limited to ${limits.cpuMillicores}m`;
  }
  if (need.mostMemoryMi > limits.memoryMi) {
    return `it may use up to ${gi(need.mostMemoryMi)} of memory, and a temporary instance is limited to ${gi(limits.memoryMi)}`;
  }
  if (need.storageMi > limits.storageMi) {
    return `its volumes ask for ${gi(need.storageMi)}, and a temporary instance is limited to ${gi(limits.storageMi)}`;
  }
  return null;
}
