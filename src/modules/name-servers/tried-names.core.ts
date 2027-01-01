import { isIP } from 'node:net';

/** Where the images of Flui come from: a name every server has to find. */
export const TRIED_NAME = 'ghcr.io';

const MOST_NAMES = 12;
const NAME = /^(?=.{4,253}$)[a-z0-9_-]{1,63}(\.[a-z0-9_-]{1,63})+$/;

/** The name in an address; null for a number and for a name only this machine knows. */
export function nameIn(address: string | undefined): string | null {
  if (!address) return null;
  let host = address.trim().toLowerCase();
  try {
    if (host.includes('://')) host = new URL(host).hostname;
  } catch {
    return null;
  }
  return isIP(host) === 0 && NAME.test(host) ? host : null;
}

/** What a server looks up to show that a name server is good for this installation. */
export function namesToTry(
  addresses: readonly (string | undefined)[],
): string[] {
  const names = addresses
    .map(nameIn)
    .filter((one): one is string => one !== null);
  return [...new Set([TRIED_NAME, ...names])].slice(0, MOST_NAMES);
}
