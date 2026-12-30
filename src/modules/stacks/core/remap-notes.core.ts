import { ApplicationSourceType } from '../../applications/enums/application-source-type.enum';
import type { PlannedShared, CopyRemap } from './copy-remap.types';
import { SnapshotComponent, StackSnapshot } from './stack-snapshot.core';
import { noteOf } from './copy-notes.core';

const quoted = (names: string[]) => names.map((n) => `"${n}"`).join(', ');

/** What a person would otherwise find out later. */
export function describe(snapshot: StackSnapshot, remap: CopyRemap): void {
  const { noted, components, destination } = remap;
  for (const { source } of components) {
    const { label, jobs } = source;
    if (source.highlyAvailable) {
      noted.push(
        noteOf(
          'single_database',
          `"${label}" is highly available in the original. The copy starts as a single database.`,
        ),
      );
    }
    if (source.scaledOnQueue) {
      noted.push(
        noteOf(
          'fixed_size',
          `"${label}" adds copies of itself as its queue grows. In the copy it runs a fixed number of them until it is connected to a queue.`,
        ),
      );
    }
    if (jobs.length) {
      noted.push(
        noteOf(
          'jobs_off',
          `The scheduled jobs of "${label}" are copied switched off: ${jobs.map((j) => j.name).join(', ')}. Turn them on one by one.`,
        ),
      );
    }
  }
  const built = components.filter(({ source }) => isBuilt(source));
  if (destination.kind === 'clone' && built.length) {
    noted.push(
      noteOf(
        'releases_off',
        `A push does not release ${quoted(built.map((c) => c.source.label))} in the copy, even where it does in the original. Turn automatic releases on for the copy if it should follow its branch, or release it yourself under its own name: flui deploy --name "${built[0].title}".`,
      ),
    );
  }
  for (const { name } of sharedTogether(snapshot, remap)) {
    noted.push(
      noteOf(
        'shares_with_original',
        `The copy uses "${name}" together with the original: the same data, topics, queues and consumer groups. It can change that data and take messages meant for the original.`,
      ),
    );
  }
  if (components.some((c) => holdsData(c.source))) {
    noted.push(
      noteOf(
        'no_backups',
        destination.kind === 'clone'
          ? 'Backups are not copied, nor are their schedule and how long they are kept. On a cluster Flui protects as a whole, the copy is backed up like any other application there, with the data it holds. Elsewhere, set backups up on it if it needs them.'
          : 'Backups are not copied: the copy has no backup schedule, no backup before each release and no rule for how long backups are kept. Set them up on the copy if it needs them.',
      ),
    );
  }
  const taken = components.flatMap(({ source, variables }) =>
    variables.flatMap((v) =>
      v.answer?.use === 'source' ? [`${v.name} of "${source.label}"`] : [],
    ),
  );
  if (taken.length) {
    noted.push(
      noteOf(
        'values_of_original',
        `Taken from the original with the value it has when the copy is made, not the one it has now: ${taken.join(', ')}.`,
      ),
    );
  }
  if (remap.carriesSourceKeys && destination.kind === 'instance') {
    noted.push(
      noteOf(
        'keys_of_original',
        'The copy is given keys of the original, so it can only be made with its network closed.',
      ),
    );
  }
}

const isBuilt = ({ configuration }: SnapshotComponent): boolean =>
  (configuration as { sourceType?: string }).sourceType ===
  ApplicationSourceType.GIT_BUILD;

const holdsData = ({ configuration }: SnapshotComponent): boolean =>
  !!(configuration as { volumes?: unknown[] }).volumes?.length;

const sharedTogether = (snapshot: StackSnapshot, remap: CopyRemap) =>
  remap.shared.filter((s) => isTogether(snapshot, s));

/** What the copy uses together with the original: what the stack shares, and the addresses outside it that were answered for. */
export function usedTogether(
  snapshot: StackSnapshot,
  remap: CopyRemap,
): string[] {
  const left = new Set(remap.toConfirm.map((c) => `${c.component} ${c.field}`));
  return [
    ...sharedTogether(snapshot, remap).map(({ name }) => JSON.stringify(name)),
    ...remap.components.flatMap(({ source, variables }) =>
      [
        ...variables.flatMap((v) =>
          v.answer?.use === 'source' && v.original?.why === 'address'
            ? [v.name]
            : [],
        ),
        ...source.outside.filter((f) => !left.has(`${source.label} ${f}`)),
      ].map(
        (name) => `${JSON.stringify(name)} of ${JSON.stringify(source.label)}`,
      ),
    ),
  ];
}

/** False for one chosen in the place of what the original uses. */
function isTogether(snapshot: StackSnapshot, used: PlannedShared): boolean {
  const declared = snapshot.shared.find((d) => d.name === used.name);
  return used.application
    ? used.application.id === declared.application?.id
    : used.address === declared.address;
}
