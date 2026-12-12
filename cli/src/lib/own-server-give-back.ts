import {
  giveBackResultOf,
  GiveBackResult,
  ownServerGiveBackCommand,
} from '../../../src/modules/infrastructure/clusters/utils/own-server-give-back';
import { CliSshService } from '../services/cli-ssh.service';

export const GIVE_BACK_PASSWORD_NOTE =
  'SSH there still refuses passwords, as you chose. To change that, remove /etc/ssh/sshd_config.d/00-flui.conf and reload SSH.';

export function giveBackGuideLines(): string[] {
  return [
    '  Give one of your own servers back',
    '',
    '  Run this on the server, as root or as a user with sudo. It removes the cluster software and its data,',
    "  Flui's services, network, firewall and logs, and Flui's own way in last. Your keys, users and packages stay.",
    '',
    `    ${ownServerGiveBackCommand()}`,
    '',
    '  In a shell that is already root, `| sh` replaces `| sudo sh` at the end. It prints FLUI_SERVER_GIVEN_BACK',
    '  when everything came off, and it is safe to run again.',
    '',
    '  From your computer, with an SSH key that already opens the server:',
    '    flui cluster uninstall-command --run --host <address> [--user <user>] [--ssh-key <path>]',
    '',
    '  Deleting a cluster on your own servers already does this on every server Flui reaches.',
    '',
  ];
}

/**
 * Gives a server back over the person's own SSH access. Nothing is added to
 * the server on the way: only a key that already opens it is used.
 */
export async function giveBackOverSsh(
  ssh: CliSshService,
  opts: { host: string; port: number; user: string; sshKey?: string },
): Promise<GiveBackResult> {
  const keyPath = await ssh.existingKeyThatOpens({
    host: opts.host,
    port: opts.port,
    user: opts.user,
    explicitKeyPath: opts.sshKey,
  });
  if (!keyPath) {
    return {
      outcome: 'failed',
      problem: `No SSH key on this computer opens ${opts.user}@${opts.host}. Run the command on the server instead: drop --run to print it.`,
    };
  }
  const shell = opts.user === 'root' ? 'sh' : 'sudo -n sh';
  try {
    const out = await ssh.sshExecWithKey({
      host: opts.host,
      port: opts.port,
      user: opts.user,
      keyPath,
      command: ownServerGiveBackCommand(shell),
      timeoutMs: 15 * 60 * 1000,
    });
    return giveBackResultOf(out);
  } catch (error) {
    const message = (error as Error).message;
    const sudo = /sudo/i.test(message) && opts.user !== 'root';
    return {
      outcome: 'failed',
      problem: sudo
        ? `${opts.user} needs sudo without a password for this. Run the command on the server instead: drop --run to print it.`
        : message,
    };
  }
}
