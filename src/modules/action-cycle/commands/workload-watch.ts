import { currentCommandId } from '../../auth/utils/actor-context';

/** What a command that changes a running application needs to see of it. */
export interface WorkloadState {
  /** The controller has read the last change; until then the counts are about the old one. */
  settled: boolean;
  desired: number;
  ready: number;
  /** Copies on the newest version of the workload. */
  updated: number;
  /** Copies of the version before, still there while the new ones come up. */
  outdated: number;
  /** The command that last restarted it, when one did. */
  restartedBy?: string;
  autoscaling?: { running: boolean | null; min: number; max: number };
}

export interface WorkloadWatch {
  look(applicationId: string): Promise<WorkloadState>;
}

/** Implemented by the applications module, so the cycle does not import it. */
export const WORKLOAD_WATCH = Symbol('workloadWatch');

export const COMMAND_ANNOTATION = 'flui.cloud/command';

/** The mark a restart leaves, so an interrupted command can tell its own restart from another. */
export function commandMark(): Record<string, string> {
  const id = currentCommandId();
  return id ? { [COMMAND_ANNOTATION]: id } : {};
}
