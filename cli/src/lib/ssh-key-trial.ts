import type { SshAccessNode, SshKey } from './ssh-access-view';

export const keyLabel = (k: SshKey): string => k.comment ?? k.fingerprint;

/** How much earlier than this computer's clock a server's log may date the login just made. */
const CLOCK_SLACK_MS = 5 * 60_000;

/** Why a server is not tried from this computer, or undefined when it is. */
export function notTriedBecause(
  node: SshAccessNode,
  cluster: string,
): string | undefined {
  if (!node.reachable) return node.problem ?? 'Flui could not read it.';
  if (node.sshFrom === 'flui-only') {
    return `SSH answers only Flui's control: flui ssh ${cluster}/${node.name} is the way in.`;
  }
  if (!node.address || !node.user) return 'Flui has no address for it.';
  if (!node.personalKeys.some((k) => k.usable)) {
    return `No personal key on it: add yours with flui cluster ssh-access add-key ${cluster}.`;
  }
  return undefined;
}

export interface TrialTarget {
  address: string;
  user: string;
  port?: number;
}

/** The ssh a person would type to prove their key alone gets in: passwords are refused on this side. */
export function trialArgs(target: TrialTarget, sshKey?: string): string[] {
  const { address, user, port } = target;
  return [
    '-o',
    'PasswordAuthentication=no',
    '-o',
    'KbdInteractiveAuthentication=no',
    '-o',
    'PreferredAuthentications=publickey',
    '-o',
    'ConnectTimeout=15',
    ...(port && port !== 22 ? ['-p', String(port)] : []),
    ...(sshKey ? ['-i', sshKey, '-o', 'IdentitiesOnly=yes'] : []),
    `${user}@${address}`,
    'true',
  ];
}

export type TrialVerdict =
  | { outcome: 'proven'; key: string }
  | { outcome: 'not-recorded' }
  | { outcome: 'refused'; keys: string[] };

/** What one server's try came to: ssh's own answer, then the server's log as Flui reads it afterwards. */
export function trialVerdict(
  loggedIn: boolean,
  after: SshAccessNode | undefined,
  startedAt: number,
): TrialVerdict {
  const usable = after?.personalKeys.filter((k) => k.usable) ?? [];
  if (!loggedIn)
    return { outcome: 'refused', keys: usable.map((k) => keyLabel(k)) };
  const seen = usable
    .map((k) => ({ k, at: k.lastLogin ? Date.parse(k.lastLogin) : 0 }))
    .filter(({ at }) => at >= startedAt - CLOCK_SLACK_MS)
    .sort((a, b) => b.at - a.at)[0];
  return seen
    ? { outcome: 'proven', key: keyLabel(seen.k) }
    : { outcome: 'not-recorded' };
}
