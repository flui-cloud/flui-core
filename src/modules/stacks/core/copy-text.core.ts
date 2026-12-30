/* eslint-disable sonarjs/function-return-type, sonarjs/redundant-type-aliases --
   What they return is one union, told apart by whoever reads it. `CopyTree` says
   what an unknown value stands for. */
import {
  HOST_RUN,
  NamedApp,
  SourceNames,
  isMailbox,
  isOwnSpace,
  nameIn,
} from './source-names.core';

/** Where the copy's own name, address or secret goes. */
export type Hole =
  | { put: 'slug'; app: string }
  | { put: 'install'; install: string }
  | { put: 'namespace' }
  | { put: 'address'; app: string; host: string }
  | { put: 'variable'; app: string; variable: string; encoded?: true }
  | { put: 'shared'; dependency: string; after: string; port?: string };

/** Text as it is, or text with the places where the copy differs from its source. */
export type CopyText = string | { $text: Array<string | Hole> };

/** Any value, with its strings as `CopyText`. */
export type CopyTree = unknown;

/** A value that must not be written down, and the variable that holds it. */
export interface KnownSecret {
  app: string;
  variable: string;
  value: string;
}

export const piecesOf = (text: CopyText): Array<string | Hole> =>
  typeof text === 'string' ? [text] : text.$text;

export const holesOf = (text: CopyText): Hole[] =>
  piecesOf(text).filter((p): p is Hole => typeof p !== 'string');

export const wordsOf = (text: CopyText): string[] =>
  piecesOf(text).filter((p): p is string => typeof p === 'string');

/** What a name or address of the copy itself reads as in `flatten`. */
const OWN = 'x0own0x';

const readAs = (piece: string | Hole): string => {
  if (typeof piece === 'string') return piece;
  return piece.put === 'variable' ? '${HOLE}' : OWN;
};

/** One text again, where a hole reads as a reference: what is left to find in it was written out. */
export const flatten = (text: CopyText): string =>
  piecesOf(text).map(readAs).join('');

function joined(pieces: Array<string | Hole>): CopyText {
  const out: Array<string | Hole> = [];
  for (const piece of pieces) {
    const last = out.length - 1;
    if (piece === '') continue;
    if (typeof piece === 'string' && typeof out[last] === 'string') {
      out[last] += piece;
    } else {
      out.push(piece);
    }
  }
  if (out.every((p) => typeof p === 'string')) return out.join('');
  return { $text: out };
}

/** Long and varied enough that finding it means it was put there. */
export const isStrong = (value: string): boolean =>
  value.length >= 12 ||
  (value.length >= 8 && /[a-z]/i.test(value) && /\d/.test(value));

function withoutSecrets(
  text: string,
  secrets: KnownSecret[],
): Array<string | Hole> {
  const forms = secrets
    .filter((s) => isStrong(s.value))
    .flatMap(({ app, variable, value }) => {
      const encoded = encodeURIComponent(value);
      return [
        { value, hole: { put: 'variable', app, variable } as Hole },
        ...(encoded === value
          ? []
          : [
              {
                value: encoded,
                hole: {
                  put: 'variable',
                  app,
                  variable,
                  encoded: true,
                } as Hole,
              },
            ]),
      ];
    })
    .sort((a, b) => b.value.length - a.value.length);
  let pieces: Array<string | Hole> = [text];
  for (const { value, hole } of forms) {
    pieces = pieces.flatMap((piece) =>
      typeof piece === 'string' && piece.includes(value)
        ? piece
            .split(value)
            .flatMap((part, i) => (i === 0 ? [part] : [hole, part]))
        : [piece],
    );
  }
  return pieces;
}

function hostPieces(run: string, names: SourceNames): Array<string | Hole> {
  const host = names.hosts.find((h) => h.host === run.toLowerCase());
  if (host) return [{ put: 'address', app: host.app, host: host.host }];

  const out: Array<string | Hole> = [];
  let last: NamedApp | null = null;
  run.split('.').forEach((label, i) => {
    if (i > 0) out.push('.');
    const found = nameIn(label, names);
    if (found) {
      out.push(
        found.before,
        found.of === 'app'
          ? { put: 'slug', app: found.app.id }
          : { put: 'install', install: found.install.id },
        found.after,
      );
      last = found.of === 'app' ? found.app : null;
      return;
    }
    const isSpace =
      label.toLowerCase() === last?.namespace ||
      (isOwnSpace(label) && names.apps.some((a) => a.namespace === label));
    out.push(isSpace ? { put: 'namespace' } : label);
    last = null;
  });
  return out;
}

const PORT = /^:(\d{1,5})(?!\d)/;

/** The shared application a host is the address of, in any of the forms that reach it. */
function sharedPiece(
  run: string,
  rest: string,
  names: SourceNames,
): { hole: Hole; taken: number } | null {
  const port = PORT.exec(rest)?.[1];
  const taken = port ? port.length + 1 : 0;
  const put = (dependency: string, after: string) => ({
    hole: {
      put: 'shared' as const,
      dependency,
      after,
      ...(port ? { port } : {}),
    },
    taken,
  });
  const outside = names.sharedHosts.find((h) => h.host === run.toLowerCase());
  if (outside) return put(outside.dependency, '');

  const [label, namespace, ...tail] = run.toLowerCase().split('.');
  const found = nameIn(label, { apps: names.shared, installs: [] });
  if (found?.of !== 'app' || found.before) return null;
  const { app } = found;
  if (!/^-(?:svc|pooler|headless)$/.test(found.after)) return null;
  if (namespace && namespace !== app.namespace) return null;
  if (!['', 'svc', 'svc.cluster.local'].includes(tail.join('.'))) return null;
  return put((app as SourceNames['shared'][number]).dependency, found.after);
}

function withoutNames(text: string, names: SourceNames): Array<string | Hole> {
  const out: Array<string | Hole> = [];
  let at = 0;
  for (const match of text.matchAll(HOST_RUN)) {
    const [run] = match;
    const end = match.index + run.length;
    if (match.index < at) continue;
    out.push(text.slice(at, match.index));
    const rest = text.slice(end);
    const shared = sharedPiece(run, rest, names);
    if (shared) out.push(shared.hole);
    else if (isMailbox(text.slice(0, match.index), rest)) out.push(run);
    else for (const piece of hostPieces(run, names)) out.push(piece);
    at = end + (shared?.taken ?? 0);
  }
  out.push(text.slice(at));
  return out;
}

/** Takes the source's names and secrets out of a text, leaving where each one goes. */
export function compileText(
  text: string,
  names: SourceNames,
  secrets: KnownSecret[] = [],
): CopyText {
  return joined(
    withoutSecrets(text, secrets).flatMap((piece) =>
      typeof piece === 'string' ? withoutNames(piece, names) : [piece],
    ),
  );
}

export function compileTree(
  value: unknown,
  compile: (text: string) => CopyText,
): CopyTree {
  if (typeof value === 'string') return compile(value);
  if (Array.isArray(value)) return value.map((v) => compileTree(v, compile));
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, v]) => [key, compileTree(v, compile)]),
  );
}

export function isCopyText(value: unknown): value is CopyText {
  return (
    typeof value === 'string' ||
    (!!value &&
      typeof value === 'object' &&
      Array.isArray((value as { $text?: unknown }).$text))
  );
}

/** Null when something the text needs has no value yet. */
export function renderText(
  text: CopyText,
  fill: (hole: Hole) => string | null,
): string | null {
  let out = '';
  for (const piece of piecesOf(text)) {
    const value = typeof piece === 'string' ? piece : fill(piece);
    if (value === null) return null;
    out += value;
  }
  return out;
}

export function renderTree(
  value: CopyTree,
  render: (text: CopyText) => string,
): unknown {
  if (isCopyText(value)) return render(value);
  if (Array.isArray(value)) return value.map((v) => renderTree(v, render));
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, v]) => [key, renderTree(v, render)]),
  );
}

/** Every text of a tree, with where it is. */
export function textsIn(
  value: CopyTree,
  path: string[] = [],
): Array<{ path: string[]; text: CopyText }> {
  if (isCopyText(value)) return [{ path, text: value }];
  if (value === null || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, v]) =>
    textsIn(v, [...path, key]),
  );
}
