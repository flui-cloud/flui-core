import { ServerKey } from './contract.generated';

const MARK = 'carried:';

/**
 * Some providers keep no list of SSH keys: a key goes along with each server.
 * Its id is then the key itself, so a server can be made from the id alone.
 */
export const carriedKeyId = (name: string, publicKey: string): string =>
  `${MARK}${name}|${publicKey.trim()}`;

export function carriedKey(id: string): ServerKey | null {
  if (!id.startsWith(MARK)) return null;
  const at = id.lastIndexOf('|');
  return { name: id.slice(MARK.length, at), publicKey: id.slice(at + 1) };
}
