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

export interface IssuedInstallCommand {
  command: string;
  remoteCommand?: string | null;
  expiresAt: string;
  host?: string | null;
}

export function issueInstallCommand(
  apiClient: ApiClient,
  clusterId: string,
): Promise<IssuedInstallCommand> {
  return apiClient.post<IssuedInstallCommand>(
    `/infrastructure/clusters/${clusterId}/byos-master/install-command`,
    {},
  );
}

/** Every way to run the command, for someone who may have neither this CLI's SSH nor a shell on the server. */
export function installGuideLines(
  issued: IssuedInstallCommand,
  name: string,
): string[] {
  const where = issued.host ?? 'the server';
  const until = new Date(issued.expiresAt).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
  });
  const lines = [
    `  The creation waits for one command on ${chalk.bold(where)}. It works once, until ${until}.`,
    '',
  ];
  if (issued.remoteCommand) {
    lines.push(
      '  From your computer, in a terminal. It asks for the server password, or uses the SSH key you gave your provider:',
      '',
      `    ${chalk.cyan(issued.remoteCommand)}`,
      '',
      "  Or on the server itself, as root (also in your provider's web console):",
    );
  } else {
    lines.push('  On the server, as root:');
  }
  lines.push(
    '',
    `    ${chalk.cyan(issued.command)}`,
    '',
    chalk.dim(
      `  Or let this CLI open the server with your SSH access: flui cluster install-command ${name} --run`,
    ),
    '',
  );
  return lines;
}

/**
 * Runs an issued command on the server over the operator's SSH. On failure it
 * prints the ways to run it by hand, since the creation goes on waiting.
 */
export async function runIssuedOnOwnedHost(
  issued: IssuedInstallCommand,
  opts: { host: string; user: string; sshKey?: string; name: string },
  openSsh: () => Promise<OwnedHostSsh>,
): Promise<boolean> {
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
    for (const line of installGuideLines(issued, opts.name)) console.log(line);
    return false;
  } finally {
    await opened?.close();
  }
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
  const issued = await issueInstallCommand(apiClient, clusterId);
  if (opts.printOnly) {
    for (const line of installGuideLines(issued, opts.name)) console.log(line);
    return false;
  }
  await runIssuedOnOwnedHost(issued, opts, openSsh);
  return true;
}
