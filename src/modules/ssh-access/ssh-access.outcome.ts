import type { OutcomeAnswer } from '../action-cycle/commands/command-outcome.core';
import type { CommandArguments } from '../action-cycle/commands/command.core';
import type { SshAccessChangeDto } from './ssh-access.dto';

type Nodes = SshAccessChangeDto['nodes'];

const servers = (n: number): string => `${n} server${n === 1 ? '' : 's'}`;

/** Every server is changed on its own, so the call succeeds even when some refuse. */
function onServers(result: unknown, done: string): OutcomeAnswer {
  const nodes: Nodes = (result as SshAccessChangeDto | null)?.nodes ?? [];
  if (nodes.length === 0) {
    return {
      state: 'uncertain',
      reason: 'no_servers',
      says: 'No server answered, so nothing was changed that Flui knows of.',
    };
  }
  const failed = nodes.filter((node) => node.outcome === 'failed');
  if (failed.length === 0) {
    return { state: 'succeeded', says: `${done} on ${servers(nodes.length)}.` };
  }
  const why = failed
    .map((node) => `${node.name}: ${node.problem ?? 'no reason was given'}`)
    .join('; ');
  return {
    state: 'failed',
    reason: failed.length === nodes.length ? 'failed' : 'partly_done',
    says: `It did not work on ${failed.length} of ${servers(nodes.length)}. ${why}.`,
  };
}

export const sshKeyAdded = (result: unknown): OutcomeAnswer =>
  onServers(result, 'The key can log in');

export const passwordLoginSet = (
  result: unknown,
  args?: CommandArguments,
): OutcomeAnswer =>
  onServers(
    result,
    (args?.body as { allowed?: unknown } | undefined)?.allowed === false
      ? 'Password login is off'
      : 'Password login is back to its own setting',
  );
