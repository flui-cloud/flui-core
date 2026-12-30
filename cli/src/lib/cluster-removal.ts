/** What the API answers for a cluster whose deletion stopped part way. */
const DELETION_FAILED = 'deletion_failed';

export interface LeftAtProvider {
  kind: string;
  name: string;
  id?: string;
  status?: string;
}

const KINDS: Record<string, string> = {
  server: 'Server',
  volume: 'Disk',
  'ssh-key': 'SSH key',
  firewall: 'Firewall',
};

/** Why `--remove-anyway` cannot be used on this cluster yet, or null when it can. */
export function removeAnywayRefusal(
  name: string,
  status: string,
): string | null {
  if (status === DELETION_FAILED) return null;
  return (
    `--remove-anyway is only for a cluster whose deletion failed, and "${name}" is ${status}.\n` +
    `Run \`flui cluster destroy ${name}\` first: it deletes everything at the provider.`
  );
}

export function destroyPath(clusterId: string, removeAnyway: boolean): string {
  return `/infrastructure/clusters/${clusterId}${removeAnyway ? '?removeAnyway=true' : ''}`;
}

export function afterFailureLines(name: string): string[] {
  return [
    '  The cluster is still in Flui, and what is left of it may still be billed.',
    `  Try again:                 flui cluster destroy ${name}`,
    `  Give up on what is left:   flui cluster destroy ${name} --remove-anyway`,
  ];
}

export function leftAtProviderLines(
  left: readonly LeftAtProvider[] | undefined,
): string[] {
  if (!left?.length) {
    return ['  All nodes and associated resources have been removed.'];
  }
  return [
    '  Flui could not confirm these are gone. Check them at your provider:',
    ...left.map(({ kind, name, id }) => {
      const reference = id ? ` (${id})` : '';
      return `  ! ${KINDS[kind] ?? kind} ${name}${reference}`;
    }),
  ];
}
