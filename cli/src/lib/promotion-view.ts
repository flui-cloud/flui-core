import chalk from 'chalk';

interface PromotionVersion {
  revisionNumber: number | null;
  digest: string | null;
  commitSha: string | null;
}

interface PromotionNotice {
  code: string;
  message: string;
}

interface PromotionApp {
  id: string;
  name: string;
  version: PromotionVersion | null;
}

export interface PromotionPreview {
  possible: boolean;
  from: PromotionApp;
  to: PromotionApp;
  refusals: PromotionNotice[];
  /** What a person has to accept first; null when nothing. */
  confirmation: PromotionNotice | null;
  warnings: string[];
  /** The warnings again, by what they are about. */
  noted?: PromotionNotice[];
  keeps: string[];
  differences: {
    variablesOnlyOnSource: string[];
    variablesOnlyHere: string[];
    settings: string[];
  };
  /** Tried together with it in a temporary instance, and not released yet. */
  alsoToRelease?: Array<{
    fromApplicationId: string;
    applicationId: string;
    name: string;
  }>;
}

export function versionWords(version: PromotionVersion | null): string {
  if (!version) return 'nothing yet';
  const { revisionNumber, digest, commitSha } = version;
  return [
    revisionNumber ? `version ${revisionNumber}` : 'the current version',
    commitSha ? `commit ${commitSha.slice(0, 7)}` : null,
    digest
      ? `image ${digest.replace(/^sha256:/, '').slice(0, 12)}`
      : 'image not known',
  ]
    .filter(Boolean)
    .join(', ');
}

/** The preview as the terminal shows it, reasons in the words of the API. */
export function previewLines(preview: PromotionPreview): string[] {
  const { from, to, refusals, warnings, keeps, differences } = preview;
  const lines = [
    '',
    `  ${chalk.bold(from.name)}: ${versionWords(from.version)}`,
    `  ${chalk.bold(to.name)}: now ${versionWords(to.version)}`,
    '',
  ];
  if (refusals.length) {
    lines.push(chalk.red('  This cannot be promoted:'));
    for (const { message } of refusals) lines.push(`    - ${message}`);
    lines.push('');
    return lines;
  }
  lines.push(
    `  Only the image changes. ${to.name} keeps its own ${keeps.join(', ')}.`,
  );
  const different = [
    named(`Variables only ${from.name} has`, differences.variablesOnlyOnSource),
    named(`Variables only ${to.name} has`, differences.variablesOnlyHere),
    named('Also different', differences.settings),
  ].filter((line) => line !== null);
  if (different.length) lines.push('', '  Still different afterwards:');
  lines.push(...different.map((line) => `    ${line}`));
  if (warnings.length) lines.push('');
  lines.push(...warnings.map((text) => chalk.yellow(`  ! ${text}`)), '');
  return lines;
}

function named(what: string, names: string[]): string | null {
  return names.length ? `${what}: ${names.join(', ')}` : null;
}
