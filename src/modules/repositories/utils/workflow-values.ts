import { posix } from 'node:path';
import { BadRequestException } from '@nestjs/common';

/** What would be read as more than the one value it is, by YAML or by GitHub. */
const MORE_THAN_A_VALUE =
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u0008\u000a-\u001f\u007f-\u009f\u2028\u2029]|\$\{\{/;

/** Facts of the run anyone who reads the repository knows already. */
const PUBLIC_EXPRESSION =
  /\$\{\{\s*github\.(?:actor|event_name|ref|ref_name|repository|repository_owner|run_id|run_number|server_url|sha)\s*\}\}/g;

/** What the builder fetches from elsewhere, or fills in, instead of a folder. */
const NOT_A_PATH = /\{\{|:\/\/|^[\w.-]+@[\w.-]+:|^github\.com\//i;

const NEEDS_NO_QUOTES = /^[\w./][\w./@+-]*$/;

export function isPlainValue(value: unknown): value is string {
  return typeof value === 'string' && !MORE_THAN_A_VALUE.test(value);
}

export function staysInRepository(path: string): boolean {
  const place = posix.normalize(path);
  return (
    // The builder trims what it is given, and would read another path.
    path === path.trim() &&
    !NOT_A_PATH.test(path) &&
    !posix.isAbsolute(place) &&
    place !== '..' &&
    !place.startsWith('../')
  );
}

/** Quoted only when YAML would read it as something else. */
export function workflowScalar(value: string): string {
  return NEEDS_NO_QUOTES.test(value) ? value : JSON.stringify(value);
}

export interface WorkflowValues {
  branch?: string;
  dockerfile?: string;
  context?: string;
  subPath?: string;
  buildArgs?: Record<string, unknown>;
}

/**
 * Whoever may release an application in Flui is not always someone who may
 * write to its repository, and a workflow reads the secrets of that repository.
 * So nothing they send becomes a step, an expression, or a file outside it.
 */
export function assertWorkflowValues(values: WorkflowValues): void {
  if (values.branch !== undefined) assertPlain('The branch', values.branch);
  for (const [what, path] of [
    ['The Dockerfile path', values.dockerfile],
    ['The build context', values.context],
    ['The folder of the application', values.subPath],
  ] as const) {
    if (path === undefined || path === null) continue;
    assertPlain(what, path);
    if (!staysInRepository(path)) {
      throw new BadRequestException(
        `${what} has to be a path inside the repository.`,
      );
    }
  }
  for (const [name, value] of Object.entries(values.buildArgs ?? {})) {
    if (!/^[A-Za-z_][\w.-]*$/.test(name)) {
      throw new BadRequestException(
        'The name of a build argument starts with a letter or "_" and holds only letters, digits, "_", "." and "-".',
      );
    }
    if (name.toUpperCase() === 'BUILDKIT_SYNTAX') {
      throw new BadRequestException(
        'BUILDKIT_SYNTAX is not taken as a build argument: it replaces what reads the Dockerfile. Write "# syntax=" at the top of the Dockerfile instead.',
      );
    }
    if (
      !['string', 'number', 'boolean'].includes(typeof value) ||
      !isPlainValue(
        String(value as string | number | boolean)
          .replace(/(?<!\n)\n+$/, '')
          .replaceAll(PUBLIC_EXPRESSION, ''),
      )
    ) {
      throw new BadRequestException(
        `The build argument ${name} has more than one line, a control character or a GitHub expression that could read a secret. What a build argument holds stays readable in the image.`,
      );
    }
  }
}

/** The name reaches a script of the workflow as text. */
export function assertImageName(imageName: string): void {
  if (!/^[a-z0-9][a-z0-9._/:-]*$/.test(imageName)) {
    throw new BadRequestException(
      'The folder of the application becomes part of the name of its image, so it can hold only letters, digits, "/", ".", "_" and "-".',
    );
  }
}

export function assertDockerfileValues(values: {
  nodeVersion?: string;
  javaVersion?: string;
  dotnetVersion?: string;
  packageManager?: string;
  appName?: string;
  port: number;
}): void {
  assertToolVersion('The Node.js version', values.nodeVersion);
  assertToolVersion('The Java version', values.javaVersion);
  assertToolVersion('The .NET version', values.dotnetVersion);
  if (!['npm', 'yarn', 'pnpm'].includes(values.packageManager ?? 'npm')) {
    throw new BadRequestException(
      'The package manager is one of npm, yarn and pnpm.',
    );
  }
  if (!/^[\w@][\w@./-]*$/.test(values.appName ?? 'app')) {
    throw new BadRequestException(
      'The application name can hold only letters, digits, "@", ".", "/", "_" and "-".',
    );
  }
  if (!/^\d{1,5}$/.test(String(values.port))) {
    throw new BadRequestException('The port is a number.');
  }
}

export function assertToolVersion(what: string, version?: string): void {
  if (version === undefined || version === null) return;
  if (!/^[\w.*-]+$/.test(String(version))) {
    throw new BadRequestException(`${what} is not a version.`);
  }
}

function assertPlain(what: string, value: unknown): void {
  if (!isPlainValue(value)) {
    throw new BadRequestException(
      `${what} has more than one line, a control character or "\${{", which a build cannot take.`,
    );
  }
}
