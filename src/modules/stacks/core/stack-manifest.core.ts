import { BadRequestException } from '@nestjs/common';
import Ajv, { type ErrorObject } from 'ajv';
import * as yaml from 'js-yaml';
import { yamlProblem } from '../../../common/utils/untrusted-yaml.util';
import { stackManifestSchema } from './stack-manifest.schema';

export const DEFAULT_MANIFEST_PATH = 'flui.yaml';
export const MAX_MANIFEST_LENGTH = 200_000;
const MAX_NODES = 20_000;
const MAX_LISTED = 100;
const MAX_PROBLEMS = 10;
const MAX_PROBLEM_LENGTH = 200;

export interface StackRepositorySource {
  url: string;
  path?: string;
  branch: string;
  /** The name it is deployed with, when it is not the one in its flui.yaml. */
  name?: string;
}

export interface StackCatalogSource {
  slug: string;
  version?: string;
  options?: Record<string, boolean>;
  authMode?: 'native' | 'oidc' | 'proxy' | 'none';
}

export interface StackManifestComponent {
  name: string;
  repository?: StackRepositorySource;
  catalog?: StackCatalogSource;
  partOf?: { component: string; service: string };
  exposure?: 'public' | 'internal';
  variables?: string[];
}

export interface StackManifestDependency {
  name: string;
  application?: string;
  address?: string;
  onCopy?: 'share' | 'ask';
}

export interface StackManifest {
  kind: 'Stack';
  apiVersion: 'flui.cloud/v1beta1';
  metadata: { name: string };
  components: StackManifestComponent[];
  sharedDependencies?: StackManifestDependency[];
}

const check = new Ajv({ allErrors: true, strict: false }).compile(
  stackManifestSchema,
);

/** Reads a stack file, or refuses it with everything that is wrong at once. */
export function parseStackManifest(raw: string): StackManifest {
  if (raw.length > MAX_MANIFEST_LENGTH) {
    throw invalid([`it is longer than ${MAX_MANIFEST_LENGTH} characters`]);
  }
  const parsed = readYaml(raw);
  const problems = problemsOf(parsed);
  if (problems.length) throw invalid(problems);
  return parsed as StackManifest;
}

class NotRead extends Error {}

/**
 * Stops at the first anchor: a few lines that point at each other are worth
 * gigabytes once written out, and a stack file has no use for them.
 */
function readYaml(raw: string): unknown {
  let nodes = 0;
  const listener = (_event: yaml.EventType, state: yaml.State) => {
    const { anchorMap } = state as unknown as { anchorMap: object };
    if (Object.keys(anchorMap).length > 0) {
      throw new NotRead(
        'write every part in full: aliases (& and *) are not read here',
      );
    }
    nodes += 1;
    if (nodes > 2 * MAX_NODES) {
      throw new NotRead('it has too many parts to be a stack');
    }
  };
  try {
    return yaml.load(raw, { schema: yaml.CORE_SCHEMA, listener });
  } catch (error) {
    if (error instanceof NotRead) throw invalid([error.message]);
    throw invalid([`it is not valid YAML${yamlProblem(error)}`]);
  }
}

/** The same stack always gives the same text: nothing in it depends on when or where. */
export function writeStackManifest(manifest: StackManifest): string {
  return yaml.dump(manifest, { lineWidth: -1, noRefs: true });
}

function invalid(problems: string[]): BadRequestException {
  const errors = problems.slice(0, MAX_PROBLEMS).map((p) => short(p));
  if (problems.length > errors.length) {
    errors.push(`and ${problems.length - errors.length} more`);
  }
  return new BadRequestException({
    statusCode: 400,
    message: `This stack file cannot be used: ${errors.join('; ')}`,
    errors,
  });
}

const short = (text: string, length = MAX_PROBLEM_LENGTH) =>
  text.length > length ? `${text.slice(0, length)}...` : text;

function problemsOf(parsed: unknown): string[] {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return ['it must start with kind: Stack'];
  }
  const { kind } = parsed as { kind?: unknown };
  if (kind !== 'Stack') {
    return [
      `it must say kind: Stack${typeof kind === 'string' && /^[A-Z][A-Za-z]{0,30}$/.test(kind) ? `, not ${kind}` : ''}`,
    ];
  }
  if ('instances' in parsed) {
    return [
      'instances is not part of a stack file yet: nothing would apply it. Remove it',
    ];
  }
  const tooMany = overLimit(parsed);
  if (tooMany.length) return tooMany;
  if (!check(parsed)) {
    return [...new Set((check.errors ?? []).flatMap(inWords))];
  }
  return clashesIn(parsed as StackManifest);
}

/** Counted before the schema is applied: that already costs time for every one of them. */
function overLimit(file: object): string[] {
  const { components, sharedDependencies } = file as Record<string, unknown>;
  const lists: Array<[string, unknown]> = [
    ['components', components],
    ['sharedDependencies', sharedDependencies],
  ];
  if (Array.isArray(components) && components.length <= MAX_LISTED) {
    for (const [i, component] of components.entries()) {
      lists.push([`/components/${i}/variables`, component?.variables]);
    }
  }
  return lists.flatMap(([at, list]) =>
    Array.isArray(list) && list.length > MAX_LISTED
      ? [`${at}: ${list.length} is more than the ${MAX_LISTED} a file may have`]
      : [],
  );
}

/** A `oneOf` that fails says so once; what each of its branches missed is noise. */
function inWords(error: ErrorObject): string[] {
  const at = error.instancePath || 'the file';
  if (/\/oneOf\/\d+\//.test(error.schemaPath)) return [];
  if (error.keyword === 'oneOf') {
    return [
      error.schemaPath.includes('sharedDependency')
        ? `${at}: give either an application or an address`
        : `${at}: say where it comes from with one of repository, catalog and partOf. A partOf takes no exposure and no variables`,
    ];
  }
  if (error.keyword === 'additionalProperties') {
    return [
      `${at}: ${short(error.params.additionalProperty, 60)} is not known here`,
    ];
  }
  if (error.keyword === 'required') {
    return [`${at}: ${error.params.missingProperty} is missing`];
  }
  if (error.keyword === 'type' && error.params.type === 'string') {
    return [`${at}: put the value in quotes`];
  }
  return [`${at}: ${error.message}`];
}

/** What two components may not share, and what a `partOf` may point at. */
function clashesIn(manifest: StackManifest): string[] {
  const problems: string[] = [];
  const names = new Set<string>();
  const seen = new Map<string, string>();
  const claim = (name: string) => {
    if (names.has(name)) problems.push(`the name "${name}" is used twice`);
    names.add(name);
  };
  const once = (key: unknown[], name: string, what: string) => {
    const same = seen.get(JSON.stringify(key));
    if (same) problems.push(`"${name}" and "${same}" are the same ${what}`);
    else seen.set(JSON.stringify(key), name);
  };
  for (const { name, repository, partOf } of manifest.components) {
    claim(name);
    if (repository) {
      const path = repository.path ?? DEFAULT_MANIFEST_PATH;
      const { url, branch, name: as = '' } = repository;
      once([url.toLowerCase(), path, branch, as], name, 'application');
    }
    if (partOf) {
      const owner = manifest.components.find(
        (c) => c.name === partOf.component,
      );
      if (!owner?.repository) {
        problems.push(
          `"${name}" is part of "${partOf.component}", which is not a component from a repository of this stack`,
        );
      }
      once([partOf.component, partOf.service], name, 'service');
    }
  }
  for (const { name } of manifest.sharedDependencies ?? []) claim(name);
  return problems;
}

const GITHUB = 'https://github.com/';

/** `owner/repo` as the address a stack file carries: no credentials, no `.git`. */
export const repositoryUrl = (fullName: string): string =>
  `${GITHUB}${fullName}`;

export function repositoryFullName(url: string): string {
  return url.slice(GITHUB.length).replace(/\.git$/, '');
}

export const sameRepository = (a: string, b: string): boolean =>
  a.toLowerCase() === b.toLowerCase();

/** `owner/repo` out of a clone address, credentials and all; null for another host. */
export function fullNameOfClone(gitUrl: string | undefined): string | null {
  const found = /github\.com[/:]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(
    gitUrl ?? '',
  );
  return found?.[1] ?? null;
}
