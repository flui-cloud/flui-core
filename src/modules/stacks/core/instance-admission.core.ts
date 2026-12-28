import { StackInstanceOrigin } from '../entities/stack-instance.entity';
import { StackEntity } from '../entities/stack.entity';
import {
  STACK_INSTANCE_CLUSTER_CODE,
  STACK_INSTANCE_DISK_CODE,
  STACK_INSTANCE_LIMIT_CODE,
  STACK_INSTANCE_NO_ROOM_CODE,
  STACK_INSTANCE_OPEN_CODE,
  STACK_INSTANCE_TOO_LARGE_CODE,
  STACK_INSTANCE_TOO_LONG_CODE,
  stackConflict,
} from '../stack-errors';
import { DEFAULT_INSTANCE_HOURS, InstanceLimits } from './instance-limits.core';
import { InstanceNeed, tooLarge } from './instance-room.core';

/** What asking for an instance now would be answered. */
export interface InstanceForecast {
  limits: InstanceLimits;
  /** The instances there are already, which the limits count. */
  counted: { stack: number; project: number; installation: number };
  need: InstanceNeed;
  /** Null when it was not looked for, because the cluster takes nothing. */
  room: 'now' | 'new_server' | 'none' | null;
  expiresAt: Date;
  /** The refusals, all of them and not only the first. */
  blocked: Array<{ code: string; message: string }>;
}

/** The limits in force, and whose each one is. */
export interface Bounds {
  limits: InstanceLimits;
  of: (key: 'maxHours' | 'openAddresses') => string;
}

export interface Counted {
  of: string;
  open: number;
  most: number;
}

export const isOfFork = (origin: StackInstanceOrigin | undefined): boolean =>
  !!origin?.pullRequest?.fork;

const HOUR = 3_600_000;

export function assertLifetime(
  { limits: { maxHours }, of }: Bounds,
  from: Date,
  until: Date,
): void {
  if (until.getTime() <= Date.now()) {
    throw stackConflict(
      STACK_INSTANCE_TOO_LONG_CODE,
      'The end of a temporary instance has to be in the future.',
    );
  }
  if (until.getTime() <= from.getTime() + maxHours * HOUR) return;
  throw stackConflict(
    STACK_INSTANCE_TOO_LONG_CODE,
    `A temporary instance lives at most ${maxHours} hours from when it is made: it is the limit of ${of('maxHours')}. Choose an earlier end.`,
  );
}

/** What is asked for, or what its stack says. Those of forks are cut to a day, whatever the stack says of its own. */
export function assertLifetimeOf(
  bounds: Bounds,
  { instanceDefaults }: StackEntity,
  expiresAt: Date | undefined,
  fork = false,
): void {
  if (expiresAt) {
    assertLifetime(bounds, new Date(), expiresAt);
    return;
  }
  if (!fork) assertDefaultHours(bounds, instanceDefaults?.hours);
}

export function assertDefaultHours(
  { limits: { maxHours }, of }: Bounds,
  hours: number | undefined,
): void {
  if (!hours || hours <= maxHours) return;
  throw stackConflict(
    STACK_INSTANCE_TOO_LONG_CODE,
    `The temporary instances of this stack last ${hours} hours when nobody says otherwise, and ${maxHours} is the limit of ${of('maxHours')}. Ask for an earlier end, or change what the stack says.`,
  );
}

export function assertMayOpen({ limits, of }: Bounds): void {
  if (limits.openAddresses) return;
  throw stackConflict(
    STACK_INSTANCE_OPEN_CODE,
    `A temporary instance is not opened without a sign-in here: ${of('openAddresses')} does not allow it. Ask for it with a sign-in, or ask an administrator to allow it.`,
  );
}

export const defaultExpiry = (
  { maxHours }: InstanceLimits,
  { instanceDefaults }: StackEntity,
): Date => {
  const usual = instanceDefaults?.hours ?? DEFAULT_INSTANCE_HOURS;
  return new Date(Date.now() + Math.min(usual, maxHours) * HOUR);
};

export const diskOnOneServer = () =>
  stackConflict(
    STACK_INSTANCE_DISK_CODE,
    'There is no room on this cluster for this temporary instance as it is, and another server would end the disk limit it must have: each server only counts what is on its own disk. Free some room, or choose another cluster.',
  );

export const clusterSilent = () =>
  stackConflict(
    STACK_INSTANCE_CLUSTER_CODE,
    'The cluster does not answer, so Flui cannot tell whether there is room on it. Try again once it does.',
  );

export const noRoom = (need: InstanceNeed, why: string) =>
  stackConflict(
    STACK_INSTANCE_NO_ROOM_CODE,
    `There is no room on this cluster for this temporary instance: it needs about ${need.cpuMillicores}m of CPU and up to ${need.peakMemoryMi}Mi of memory. ${why}`,
  );

export function assertSize(need: InstanceNeed, limits: InstanceLimits): void {
  const large = tooLarge(need, limits);
  if (!large) return;
  throw stackConflict(
    STACK_INSTANCE_TOO_LARGE_CODE,
    `This temporary instance is too large: ${large}.`,
  );
}

export function assertPlace(counts: Counted[]): void {
  const full = counts.find(({ open, most }) => open >= most);
  if (!full) return;
  throw stackConflict(
    STACK_INSTANCE_LIMIT_CODE,
    `${full.of} has ${full.open} temporary instances, and the limit is ${full.most}. Remove one, or ask an administrator to raise the limit.`,
  );
}
