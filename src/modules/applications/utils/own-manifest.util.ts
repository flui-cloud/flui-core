import { readUntrustedYaml } from '../../../common/utils/untrusted-yaml.util';
import { ApplicationManifest } from '../interfaces/application-manifest.interface';
import { validateApplicationManifest } from './application-manifest.util';

const MANIFEST = /(^|\/)flui\.ya?ml$/;
/** As far as Flui looks for the applications of a repository. */
export const MAX_DEPTH = 4;
export const MAX_MANIFESTS = 10;

interface Tree {
  tree?: Array<{ type?: string; path?: string }>;
  truncated?: boolean;
}

/** One flui.yaml as it was read: what it says, or why it is not valid. */
export interface FoundManifest {
  path: string;
  name?: string;
  application: boolean;
  manifest?: ApplicationManifest;
  problem?: string;
}

const folderOf = (path: string): string => path.replace(MANIFEST, '');

/** The flui.yaml files worth reading for an application, its own first. `partly` when there may be more. */
export function manifestPaths(
  tree: Tree,
  ownFolder: string,
): { paths: string[]; partly: boolean } {
  const all = (tree.tree ?? [])
    .filter(
      ({ type, path }) =>
        type === 'blob' &&
        MANIFEST.test(path ?? '') &&
        !path.includes('node_modules/'),
    )
    .map(({ path }) => path);
  const isOwn = (path: string) => folderOf(path) === ownFolder;
  const paths = all
    .filter((path) => isOwn(path) || path.split('/').length <= MAX_DEPTH)
    .sort(
      (a, b) =>
        Number(isOwn(b)) - Number(isOwn(a)) ||
        a.split('/').length - b.split('/').length ||
        a.localeCompare(b),
    )
    .slice(0, MAX_MANIFESTS);
  return { paths, partly: !!tree.truncated || paths.length < all.length };
}

/**
 * The one in the folder of the application, then the one with its name, then
 * the only one there is. Never another that happens to be the valid one: what
 * it says is not about this application.
 */
export function ownManifest(
  manifests: FoundManifest[],
  title: string,
  subPath: string | undefined,
  partly: boolean,
): FoundManifest | undefined {
  const here = manifests.find((m) => folderOf(m.path) === (subPath ?? ''));
  const named = manifests.filter((m) => m.name === title);
  if (here && (subPath || here.name === title)) return here;
  if (named.length === 1) return named[0];
  // Nothing recorded a folder: it was built from the root.
  if (here) return here;
  return manifests.length === 1 && !partly ? manifests[0] : undefined;
}

export function foundManifest(path: string, content: string): FoundManifest {
  const { kind, name } = whatItSays(content);
  try {
    const { manifest } = validateApplicationManifest(content);
    return { path, name, application: true, manifest };
  } catch (error) {
    return {
      path,
      name,
      // What cannot be read may well have been one.
      application: !['Stack', 'CatalogApp', 'AccessPolicy'].includes(kind),
      problem: (error as Error).message,
    };
  }
}

function whatItSays(content: string): { kind?: string; name?: string } {
  try {
    const said = readUntrustedYaml(content) as {
      kind?: string;
      metadata?: { name?: string };
    } | null;
    return { kind: said?.kind, name: said?.metadata?.name };
  } catch {
    return {};
  }
}
