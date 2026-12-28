import type { CommandArguments } from './command.core';
import type { Observation } from './command-observer.service';

export interface OutcomeQuestion {
  args: CommandArguments | undefined;
  /** What the route answered, when it is still known. */
  result: unknown;
  /** When the change was sent. */
  since: Date;
  commandId: string;
  /** The first operation the command started, when it started one. */
  operationId?: string;
}

/** Looks at a state that only the cluster holds. */
export interface OutcomeProbe {
  look(question: OutcomeQuestion): Promise<Observation>;
}

/** Each is implemented by the module that owns the state, so the cycle does not import it. */
export const REGISTRY_PROBE = Symbol('registryProbe');
export const COMPONENT_PROBE = Symbol('componentProbe');
export const ISSUER_PROBE = Symbol('issuerProbe');
