import { CliSshService } from '../services/cli-ssh.service';

/** `sudo` is for a user that needs it; root on a minimal image may not have it at all. */
export function installCommandFor(command: string, user: string): string {
  return user === 'root'
    ? command.replace(/\|\s*sudo bash\s*$/, '| bash')
    : command;
}

/**
 * Runs the install command Flui issued on a server the operator owns, with the
 * operator's own SSH access. The key or password never leaves this machine:
 * the API only issued the command, and the server fetches what it installs.
 */
export async function runOnOwnedHost(
  ssh: CliSshService,
  opts: {
    host: string;
    user: string;
    explicitKeyPath?: string;
    command: string;
    log: (message: string) => void;
  },
): Promise<string> {
  const port = 22;
  const access = await ssh.ensureKeyAccess({
    host: opts.host,
    port,
    user: opts.user,
    explicitKeyPath: opts.explicitKeyPath,
    password: process.env.FLUI_SSH_PASSWORD || undefined,
    log: opts.log,
  });
  return ssh.sshExecWithKey({
    host: opts.host,
    port,
    user: opts.user,
    keyPath: access.keyPath,
    command: installCommandFor(opts.command, opts.user),
    timeoutMs: 10 * 60 * 1000,
  });
}
