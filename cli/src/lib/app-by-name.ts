interface Named {
  id?: string;
  name: string;
  slug?: string;
  projectId?: string | null;
}

export interface InstalledPart {
  id?: string;
  name: string;
  slug: string;
  exposure?: string;
}

type Project = { id: string; slug: string };

/** Not an absence: whoever looks on several clusters must stop here too. */
export class SeveralAppsError extends Error {}

/** An install the name fits, told only when no application has that very name. */
export class SeveralPartsError extends Error {
  constructor(
    message: string,
    readonly parts: InstalledPart[],
  ) {
    super(message);
  }
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * The one application a name points at. A short name belongs to one only, so
 * it wins; a name can be carried by several, in other projects of the cluster
 * or in a copy, and picking one of them would act on the wrong application.
 */
export async function appByName<T extends Named>(
  apps: T[],
  name: string,
  projects: () => Promise<Project[]>,
): Promise<T | undefined> {
  const short = apps.find((a) => a.slug && same(a.slug, name));
  if (short) return short;
  const called = apps.filter((a) => same(a.name, name));
  if (called.length > 1) throw await severalCalled(name, called, projects);
  return called[0];
}

export async function severalCalled(
  name: string,
  apps: Named[],
  projects: () => Promise<Project[]>,
): Promise<SeveralAppsError> {
  const known = await projects().catch((): Project[] => []);
  const listed = apps.map(({ slug, projectId }) => {
    const project = known.find((p) => p.id === projectId);
    return project ? `${slug} (project ${project.slug})` : slug;
  });
  return new SeveralAppsError(
    `${apps.length} applications are called "${name}". Use the short name of the one you mean: ${listed.join(', ')}.`,
  );
}
