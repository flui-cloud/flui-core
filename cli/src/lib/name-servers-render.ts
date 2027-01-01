import chalk from 'chalk';
import type {
  NameServerAnswer,
  NameServersView,
  ServerNames,
} from 'src/modules/name-servers/name-servers-view.core';

const named = (one: { address: string; name: string | null }): string =>
  one.name ? `${one.address} (${one.name})` : one.address;

const answer = (one: NameServerAnswer): string =>
  one.answers
    ? chalk.green(`${one.address} answers`)
    : chalk.red(`${one.address} does not answer`);

export function serverLine(one: ServerNames): string {
  if (!one.reported) return `${one.server}: ${chalk.dim('not reported yet')}`;
  const said = one.nameServers.length
    ? one.nameServers.map(answer).join(', ')
    : chalk.yellow('none found');
  const astray =
    one.follows === false
      ? chalk.yellow('  uses others than the cluster is set to')
      : '';
  const ipv6 = one.alsoOverIpv6.length
    ? chalk.dim(
        `  (the server itself also asks ${one.alsoOverIpv6.map((v) => v.address).join(', ')})`,
      )
    : '';
  return `${one.server}: ${said}${astray}${ipv6}`;
}

export function nameServerLines(
  view: NameServersView,
  cluster: string,
): string[] {
  const lines = [
    `   ${chalk.bold(`Name servers of ${cluster}:`)} ${view.nameServers.length ? view.nameServers.map(named).join(', ') : view.says}`,
  ];
  for (const one of view.servers) lines.push(`     ${serverLine(one)}`);
  if (view.warning) lines.push(chalk.yellow(`   ! ${view.warning}`));
  const change = view.change;
  if (change) {
    const who = change.by ? ` by ${change.by}` : '';
    const when = change.endedAt ?? change.startedAt;
    lines.push(
      chalk.dim(
        `   Last change${who}${when ? `, ${new Date(when).toLocaleString()}` : ''}: ${change.says}`,
      ),
    );
    for (const note of change.notes) {
      if (note !== view.warning) lines.push(chalk.dim(`     ${note}`));
    }
  }
  return lines;
}
