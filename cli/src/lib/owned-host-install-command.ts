import chalk from 'chalk';
import ora from 'ora';
import { ApiClient } from './api-client';
import { runOnOwnedHost } from './owned-host-install';
import { CliSshService } from '../services/cli-ssh.service';

/** The operator's SSH, opened by the command that owns the local path. */
export interface OwnedHostSsh {
  ssh: CliSshService;
  close: () => Promise<void>;
}

/**
 * Issues the install command and, unless told to only print it, runs it on
 * the server over the operator's SSH. Resolves false when the command was
 * only printed: then nothing will happen until somebody runs it.
 */
export async function installOnOwnedHost(
  apiClient: ApiClient,
  clusterId: string,
  opts: {
    host: string;
    user: string;
    sshKey?: string;
    printOnly: boolean;
    name: string;
  },
  openSsh: () => Promise<OwnedHostSsh>,
): Promise<boolean> {
  const issued = await apiClient.post<{
    command: string;
    expiresAt: string;
  }>(`/infrastructure/clusters/${clusterId}/byos-master/install-command`, {});

  if (opts.printOnly) {
    console.log(
      `  Run this on ${chalk.bold(opts.host)} as root (valid until ${issued.expiresAt}):\n`,
    );
    console.log(`    ${chalk.cyan(issued.command)}\n`);
    console.log(
      chalk.dim(
        `  A new one any time: flui cluster install-command ${opts.name}\n`,
      ),
    );
    return false;
  }

  const spinner = ora(`Starting the install on ${opts.host}...`).start();
  let opened: OwnedHostSsh | null = null;
  try {
    opened = await openSsh();
    spinner.stop();
    const output = await runOnOwnedHost(opened.ssh, {
      host: opts.host,
      user: opts.user,
      explicitKeyPath: opts.sshKey,
      command: issued.command,
      log: (m) => console.log(chalk.dim(`   ${m}`)),
    });
    const last = output.trim().split('\n').pop();
    if (last) console.log(chalk.dim(`   ${last}`));
    console.log('');
    return true;
  } catch (error: any) {
    spinner.fail(`Could not run the install command on ${opts.host}`);
    console.log(chalk.red(`\n  ${error.message}\n`));
    console.log(
      `  Run it yourself on ${opts.host} as root, the creation is waiting for it:\n`,
    );
    console.log(`    ${chalk.cyan(issued.command)}\n`);
    return true;
  } finally {
    await opened?.close();
  }
}
