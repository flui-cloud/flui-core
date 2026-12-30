interface KnownBuild {
  imageRef: string;
  commitSha: string | null;
  finishedAt: string | null;
}

export interface SupersededBuild {
  applicationId: string;
  name: string;
  branch: string;
  running: KnownBuild | null;
  newest: KnownBuild;
  lastRelease: {
    at: string;
    rollback: boolean;
    by: string | null;
    origin: 'user' | 'agent' | 'ci' | 'push' | 'system' | null;
  } | null;
}

/** One application per block: what it runs, what is newer, who released last. */
export function supersededLines(apps: SupersededBuild[]): string[] {
  if (apps.length === 0) {
    return [
      'Every application that follows its branch runs the newest build Flui knows of.',
    ];
  }
  return apps
    .flatMap((app) => [
      `${app.name} (${app.branch})`,
      `  Running:      ${app.running ? commitOf(app.running) : 'not known, that build is not on record'}`,
      `  Newest build: ${commitOf(app.newest)}`,
      `  Last release: ${releaseOf(app.lastRelease)}`,
      `  To bring it there: flui app redeploy ${app.name} ${app.newest.imageRef.split('@')[0].split(':').pop()}`,
      '',
    ])
    .slice(0, -1);
}

function commitOf(build: KnownBuild): string {
  return build.commitSha?.slice(0, 7) ?? build.imageRef;
}

function releaseOf(release: SupersededBuild['lastRelease']): string {
  if (!release) return 'not known';
  const what = release.rollback ? 'went back to an earlier version, ' : '';
  return `${what}${authorOf(release)}, ${new Date(release.at).toLocaleString()}`;
}

function authorOf({
  by,
  origin,
}: NonNullable<SupersededBuild['lastRelease']>): string {
  if (origin === 'push') return 'automatic, after a push';
  if (origin === 'ci') return 'after a build asked for in Flui';
  if (by) return origin === 'agent' ? `an agent of ${by}` : `by ${by}`;
  return 'by somebody not known';
}
