import type { InstanceNetwork } from '../stacks/core/instance-settings.core';

/** What of a stack, as it is now, decides what a request about it does. Only what that request depends on. */
export interface StackState {
  /** What the copy uses together with the original, as a person knows it. */
  shares?: string[];
  /** The copy is given a key or a password of the original. */
  carriesKeys?: boolean;
  /** The copy may reach the internet. */
  reachesOut?: boolean;
  /** Anybody who has an address can open it. */
  open?: boolean;
  /** The data in an instance there is now goes with a history that was rewritten. */
  losesRewritten?: boolean;
  /** Last backups were on and will not be. */
  stopsLastBackup?: boolean;
  /** So an instance past its end, whose own has not begun, goes without it at once. */
  losesKept?: boolean;
  /** One goes when its pull request is closed, as things are. */
  removesClosed?: boolean;
  /** What the next instances reach as things are. Null when nobody chose. */
  network?: InstanceNetwork['mode'] | null;
  /** Where the instance of a pull request is or will be. Null when nobody can tell. */
  clusterId?: string | null;
  /** Pull requests of other repositories are allowed. */
  forks?: boolean;
  /** One is backed up before Flui removes it: as it will be once saved, or as things are for one that is there. */
  lastBackup?: boolean;
  /** As it will be once saved. */
  removeAfterHours?: number | null;
  /** When an instance goes away as things are. */
  endsAt?: string;
  /** Which state of its data is called good: anything that ran since may have changed it. */
  dataAt?: number;
  /** All the data that was asked for before starts empty. */
  startsEmpty?: boolean;
}

const PREFIX = 'as it is ';

/** Among what else a yes covers, so it is no longer good once any of it changes. */
export const stateToken = (state: StackState): string =>
  PREFIX + JSON.stringify(state);

/** Null when it was not read. */
export function stateFrom(taken: readonly string[]): StackState | null {
  const found = taken.find((id) => id.startsWith(PREFIX));
  return found ? (JSON.parse(found.slice(PREFIX.length)) as StackState) : null;
}

/** Throws when it was not read: whoever says the risks then says none, and the words of the action are shown whole. */
export function stateIn(taken: readonly string[]): StackState {
  const state = stateFrom(taken);
  if (!state) throw new Error('what is there now was not read');
  return state;
}

/** Whether what is there makes this more than somebody agrees to once and for all. */
export function asksAPerson(state: StackState, body: unknown): boolean {
  const { expiresAt } = (body ?? {}) as { expiresAt?: string };
  // An end nobody can read is no later one.
  const isLater = new Date(expiresAt) >= new Date(state.endsAt);
  return !!(
    state.losesRewritten ||
    state.losesKept ||
    state.forks ||
    (state.endsAt && !isLater)
  );
}
