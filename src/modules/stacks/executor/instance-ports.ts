import type { ApplicationEntity } from '../../applications/entities/application.entity';
import type { StackInstanceState } from '../core/stack-instance-state.core';
import type { StackSnapshot } from '../core/stack-snapshot.core';
import type { StackInstanceEntity } from '../entities/stack-instance.entity';

export const INSTANCE_REMOVAL_PORT = Symbol('INSTANCE_REMOVAL_PORT');

/** Takes away an instance whose removal was asked for. It never begins one. */
export interface InstanceRemovalPort {
  /** One pass. `again` while something is left to do. */
  advance(id: string): Promise<{ state: StackInstanceState; again: boolean }>;
  /** The removals it is time to look at again. */
  due(): Promise<string[]>;
}

export const INSTANCE_ADDRESSES_PORT = Symbol('INSTANCE_ADDRESSES_PORT');

/**
 * The addresses of an instance, and what decides who may open them. Without it
 * an instance has none: nothing of it is ever reachable unprotected.
 */
export interface InstanceAddressesPort {
  /**
   * The address of the instance for each public one of its stack. Asked before
   * its applications are recorded, since their settings may name it: it must
   * answer the same every time.
   */
  reserve(
    instance: StackInstanceEntity,
    snapshot: StackSnapshot,
  ): Promise<Record<string, string>>;
  /** Once everything runs, at every pass until it is null: what is still awaited. */
  publish(
    instance: StackInstanceEntity,
    applications: ApplicationEntity[],
  ): Promise<string | null>;
  /** Nobody gets to it from outside until it is published again. */
  close(instance: StackInstanceEntity): Promise<void>;
}
