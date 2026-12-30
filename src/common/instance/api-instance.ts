import { randomBytes } from 'node:crypto';
import { hostname } from 'node:os';

const APPLICATION_PREFIX = 'flui-api:';

/**
 * One process of the API on one host. In a container the process always has the
 * same number, so only the last part tells a copy from the one that ran there
 * before it was killed. Short enough that Postgres keeps it whole in
 * `application_name` (63 bytes): of a long host the end is kept, which is what
 * tells one pod from another.
 */
export function instanceIdFor(host: string): string {
  const thisOne = `:${process.pid}.${randomBytes(4).toString('hex')}`;
  const room = 63 - APPLICATION_PREFIX.length - thisOne.length;
  return `${host.slice(-room)}${thisOne}`;
}

/**
 * This copy of the API. The name it writes down is the name its sessions on the
 * database show.
 */
export const API_INSTANCE_ID = instanceIdFor(
  process.env.HOSTNAME || hostname(),
);

/**
 * What this copy calls itself on its database connections. A copy is alive
 * exactly as long as Postgres lists a session under this name, which is how
 * one copy tells whether work another one started still has an owner.
 */
export const API_APPLICATION_NAME = `${APPLICATION_PREFIX}${API_INSTANCE_ID}`;

export function instanceOfApplicationName(name: string): string | null {
  return name.startsWith(APPLICATION_PREFIX)
    ? name.slice(APPLICATION_PREFIX.length)
    : null;
}
