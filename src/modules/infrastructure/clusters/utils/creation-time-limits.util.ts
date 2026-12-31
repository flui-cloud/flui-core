const MINUTE_MS = 60_000;

/** How long the provider has to hand a server over. */
export const SERVER_PURCHASE_LIMIT_MS = 10 * MINUTE_MS;

/** How long a server has to join, installs run again on it included. */
export const JOIN_LIMIT_MS = 25 * MINUTE_MS;

/** How long the first server has to answer as a cluster. */
export const FIRST_SERVER_LIMIT_MS = 15 * MINUTE_MS;

/** How long one install of a later server may take: slow package archives included. */
export const LATER_SERVER_LIMIT_MS = 15 * MINUTE_MS;

/** How long Flui has to finish installing itself on the first server. */
export const PLATFORM_INSTALL_LIMIT_MS = 20 * MINUTE_MS;

/** How long a person has to run the install command on a server of their own. */
export const INSTALL_COMMAND_LIMIT_MS = 40 * MINUTE_MS;

export const WORKERS_AT_ONCE = 2;

/** Telling a server where to join, before the first install and after the last one. */
const HAND_OVERS_MS = 30 * MINUTE_MS;

/** Everything that comes with a server and is not one of the waits above. */
const MARGIN_MS = 15 * MINUTE_MS;

function workersLimitMs(count: number): number {
  return (
    Math.ceil(count / WORKERS_AT_ONCE) *
    (SERVER_PURCHASE_LIMIT_MS + JOIN_LIMIT_MS)
  );
}

/**
 * Bull does not stop a job past its timeout: it takes it for failed, runs the
 * next attempt beside it, and its operation is closed as lost. So a job is
 * given longer than all it may wait for, one after the other.
 */
export function addWorkersTimeoutMs(count: number): number {
  return workersLimitMs(count) + MARGIN_MS;
}

export function createClusterTimeoutMs({
  workers,
  laterServers,
  ownServer,
}: {
  workers: number;
  laterServers: number;
  ownServer: boolean;
}): number {
  return (
    (ownServer ? INSTALL_COMMAND_LIMIT_MS : SERVER_PURCHASE_LIMIT_MS) +
    FIRST_SERVER_LIMIT_MS +
    workersLimitMs(workers) +
    Math.ceil(workers / WORKERS_AT_ONCE) * HAND_OVERS_MS +
    laterServers * (HAND_OVERS_MS + JOIN_LIMIT_MS) +
    PLATFORM_INSTALL_LIMIT_MS +
    MARGIN_MS
  );
}
