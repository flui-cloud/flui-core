import chalk from 'chalk';
import type {
  ClusterLeftoversDto,
  LeftoverDto,
} from 'src/modules/leftovers/leftovers.dto';

const WHAT: Record<string, string> = {
  'application-parts': 'parts of an application',
  'project-space': 'space of a project',
  'copy-space': 'space of a finished copy',
  service: 'service of its own',
  install: 'installed application',
  'stopped-removal': 'removal left open',
};

const DATA = new Map<boolean | null, string>([
  [true, chalk.yellow('may hold data')],
  [false, 'holds no data'],
]);

function linesOfOne(left: LeftoverDto): string[] {
  const { kind, name, space, parts, holdsData, reason, suggestion } = left;
  const where = space && space !== name ? ` in ${space}` : '';
  return [
    `    ${chalk.bold(name)}${where} — ${WHAT[kind] ?? kind}, ${DATA.get(holdsData) ?? 'not known whether it holds data'}`,
    chalk.dim(`      ${reason}`),
    ...(parts.length ? [chalk.dim(`      Parts: ${parts.join(', ')}`)] : []),
    `      ${suggestion}`,
  ];
}

export function leftoversLines(clusters: ClusterLeftoversDto[]): string[] {
  if (!clusters.length) return ['', '  No clusters to look at.', ''];
  const lines = clusters.flatMap(
    ({ clusterName, verified, note, leftovers }) => [
      '',
      `  ${chalk.bold(clusterName)}`,
      ...(verified
        ? []
        : [
            chalk.yellow(
              `    This cluster could not be read, so there may be more than is listed here.${note ? ` ${note}` : ''}`,
            ),
          ]),
      ...(verified && !leftovers.length
        ? [chalk.green('    Nothing was left behind.')]
        : leftovers.flatMap(linesOfOne)),
    ],
  );
  return [
    ...lines,
    '',
    chalk.dim('  Flui lists these and removes none of them by itself.'),
    chalk.dim(
      '  Volumes no application owns are listed by: flui cluster volumes',
    ),
    '',
  ];
}
