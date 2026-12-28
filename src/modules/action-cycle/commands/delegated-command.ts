import type { Actor } from '../../auth/utils/actor-context';
import type { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';

/**
 * Marks the request object Flui builds to carry out an approved command. A
 * symbol, so nothing arriving over the network can set it.
 */
export const DELEGATED_COMMAND = Symbol('delegatedCommand');

export interface DelegatedCommand {
  commandId: string;
  grantId: string;
  user: AuthenticatedUser;
  actor: Actor;
  /** Called once every guard has passed and nothing has been changed yet. */
  onDispatch: () => Promise<void>;
}

export interface RequestWithCommand {
  [DELEGATED_COMMAND]?: DelegatedCommand;
}

/** Set by the guard when a call repeats a command that already has an answer. */
export const REPLAYED_RESULT = Symbol('replayedResult');

export interface ReplayedResult {
  value: unknown;
  commandId: string;
  proposalId: string;
  /** When Flui carried it out. */
  at?: Date;
}

export interface RequestWithReplay {
  [REPLAYED_RESULT]?: ReplayedResult;
}

/** Say on the response that it is an earlier answer, and which request it belongs to. */
export const REPLAYED_AT_HEADER = 'flui-replayed-at';
export const REPLAYED_REQUEST_HEADER = 'flui-replayed-request';
