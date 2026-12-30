/** What a key may reach, as the API returns it. Empty is no limit. */
export interface KeyLimits {
  projectIds?: string[] | null;
  applicationIds?: string[] | null;
  temporaryInstancesOnly?: boolean | null;
}

export interface KeyLimitFlags {
  project?: string[];
  'temporary-instances-only'?: boolean;
}

export function askedLimits(flags: KeyLimitFlags): KeyLimits {
  return {
    ...(flags.project?.length ? { projectIds: flags.project } : {}),
    ...(flags['temporary-instances-only']
      ? { temporaryInstancesOnly: true }
      : {}),
  };
}

/**
 * An older Flui ignores a limit it does not know and hands back a key without
 * it, so the answer is read before the key is kept.
 */
export function missingLimit(
  asked: KeyLimits,
  issued: KeyLimits,
): string | null {
  if (asked.temporaryInstancesOnly && !issued.temporaryInstancesOnly) {
    return 'temporary instances only';
  }
  const kept = issued.projectIds ?? [];
  const sameProjects =
    kept.length === asked.projectIds?.length &&
    asked.projectIds.every((id) => kept.includes(id));
  return asked.projectIds && !sameProjects ? 'the projects you named' : null;
}

export function limitWords(key: KeyLimits): string | null {
  const count = (ids: string[] | null | undefined, one: string) =>
    ids?.length ? [`${ids.length} ${one}${ids.length === 1 ? '' : 's'}`] : [];
  const words = [
    ...(key.temporaryInstancesOnly ? ['temporary instances'] : []),
    ...count(key.projectIds, 'project'),
    ...count(key.applicationIds, 'application'),
  ];
  return words.length ? words.join(', ') : null;
}
