import type { ApplicationEntity } from '../entities/application.entity';
import {
  InstancePlace,
  sameSpace,
} from '../../stacks/core/stack-instance-names.core';

type Row = Pick<
  ApplicationEntity,
  | 'name'
  | 'slug'
  | 'projectId'
  | 'sourceConfig'
  | 'stackInstanceId'
  | 'componentName'
>;

/**
 * What a manifest deploy means by "the same application", inside one cluster.
 * The name is part of it so a repository can hold several, and the project so
 * the same branch can run in two. Renaming therefore makes a new one.
 */
export interface DeployIdentity {
  repositoryId: string;
  branch: string;
  name: string;
  /** Absent when the caller named no project. */
  projectId?: string;
  /**
   * The release name the caller gave, when it gave one. It may be the slug of
   * an application that shares its name with another, which nothing else tells
   * apart.
   */
  releaseName?: string;
  /** Set when the deploy is for a temporary instance, and only then. */
  place?: InstancePlace;
}

export interface DeployTarget<T> {
  app: T | null;
  /** Applications the caller has to choose between. */
  undecided: T[];
  /** Set when naming a project is not enough to choose: several are in the same one. */
  sharingProject?: boolean;
  /** The same application in projects other than the one named, when that one has none. */
  elsewhere: T[];
}

function isSame(app: Row, identity: DeployIdentity): boolean {
  if (!sameSpace(app, identity.place)) return false;
  // Inside an instance the component is the identity: whoever deploys it may
  // have connected the repository on their own, and it can change branch.
  if (identity.place) {
    return app.componentName === identity.place.componentName;
  }
  const source = app.sourceConfig as {
    type?: string;
    repositoryId?: string;
    branch?: string;
  } | null;
  if (
    source?.type !== 'git_build' ||
    source.repositoryId !== identity.repositoryId
  ) {
    return false;
  }
  return source.branch === identity.branch && app.name === identity.name;
}

const projectOf = (app: Row) => app.projectId ?? null;

/** Whether two of these are in the same project, or both in none. */
const shareProject = (apps: Row[]): boolean =>
  new Set(apps.map(projectOf)).size < apps.length;

/** The one whose slug the caller gave, among those a name does not tell apart. */
function pickedBySlug<T extends Row>(
  apps: T[],
  identity: DeployIdentity,
): T | undefined {
  const { releaseName, projectId } = identity;
  const picked = releaseName && apps.find((app) => app.slug === releaseName);
  if (!picked || (projectId && picked.projectId !== projectId))
    return undefined;
  const twins = apps.filter((app) =>
    isSame(app, { ...identity, name: picked.name }),
  );
  return twins.length > 1 && twins.includes(picked) ? picked : undefined;
}

/**
 * The application a deploy updates, among those of a cluster, newest first.
 *
 * Without a project, the only one there is keeps being updated wherever it
 * lives, which is what every plain redeploy relies on. An application older
 * than projects has none, and naming one must not put a copy beside it.
 * Several in one project are never settled by which is newer.
 *
 * The applications of temporary instances and the others never see each other.
 */
export function resolveDeployTarget<T extends Row>(
  apps: T[],
  identity: DeployIdentity,
): DeployTarget<T> {
  const same = apps.filter((app) => isSame(app, identity));
  if (identity.place) {
    return { app: same[0] ?? null, undecided: [], elsewhere: [] };
  }
  const picked = pickedBySlug(apps, identity);
  if (picked) return { app: picked, undecided: [], elsewhere: [] };
  const oneOf = (found: T[]): DeployTarget<T> =>
    found.length > 1
      ? {
          app: null,
          undecided: found,
          elsewhere: [],
          ...(shareProject(found) ? { sharingProject: true } : {}),
        }
      : { app: found[0] ?? null, undecided: [], elsewhere: [] };
  if (!identity.projectId) return oneOf(same);
  const inProject = same.filter((app) => app.projectId === identity.projectId);
  if (inProject.length) return oneOf(inProject);
  const undecided = same.filter((app) => !app.projectId);
  return { app: null, undecided, elsewhere: undecided.length ? [] : same };
}

type Placed = Pick<ApplicationEntity, 'slug'> & {
  project?: { name: string } | null;
};

/** Where the applications are, naming only the ones the caller may read. */
export interface Places {
  readable: Placed[];
  hidden: number;
}

function describePlaces({ readable, hidden }: Places): string {
  const named = readable.map((app) =>
    app.project
      ? `${app.slug} in project "${app.project.name}"`
      : `${app.slug} in no project`,
  );
  if (hidden === 1) named.push('an application you may not see');
  if (hidden > 1) named.push(`${hidden} applications you may not see`);
  return named.join(', ');
}

interface Asked {
  projectNamed: boolean;
  sharingProject?: boolean;
}

export function undecidedTargetMessage(
  name: string,
  places: Places,
  { projectNamed, sharingProject }: Asked,
): string {
  const where = describePlaces(places);
  if (sharingProject) {
    const example = places.readable[0]?.slug;
    return (
      `"${name}" runs from this repository and branch as more than one application: ${where}. ` +
      'Say which one to update by giving its slug as the release name' +
      (example ? `, for example: flui deploy --name ${example}.` : '.')
    );
  }
  return projectNamed
    ? `"${name}" already runs from this repository and branch as ${where}. ` +
        'Deploy without a project to update it, or use another name to create a separate application.'
    : `"${name}" runs from this repository and branch in more than one place: ${where}. ` +
        'Name the project to say which one to update.';
}

export function elsewhereWarning(name: string, places: Places): string {
  return (
    `"${name}" already runs from this repository and branch as ${describePlaces(places)}. ` +
    'The project you named does not hold it, so this deploy creates a separate application there.'
  );
}

/** `owner/name` of the repository a clone address points at. */
export function repositoryNameIn(cloneUrl?: string): string | undefined {
  const [name, owner] = (cloneUrl ?? '')
    .replace(/\.git$/, '')
    .split(/[/:]/)
    .reverse();
  return owner && name ? `${owner}/${name}` : undefined;
}
