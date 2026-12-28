import type { ApplicationEntity } from '../../applications/entities/application.entity';
import type { StackSnapshot } from '../core/stack-snapshot.core';
import { InstanceData, savedIn, sharedBy } from './instance-data.core';
import { outsideServicesIn } from './real/outside-services.core';
import { isStore } from './step-scripts.core';

const quoted = (names: string[]): string =>
  [...new Set(names)]
    .sort((a, b) => a.localeCompare(b))
    .map((n) => `"${n}"`)
    .join(', ');

const NOT_CHECKED =
  'Whether some files have extended attributes, access lists or capabilities of their own, which are not saved, is not checked yet. It is when its data is first measured for a save.';

/** What is on no volume of an instance, so that saving does not keep it and putting back does not undo it. */
export function notKeptOf(
  apps: ApplicationEntity[],
  snapshot: Pick<StackSnapshot, 'components'>,
  data?: Pick<InstanceData, 'saved' | 'measured'> | null,
): string[] {
  const inMemory = quoted(
    apps
      .filter((a) => isStore(a) && !a.volumes?.length)
      .map((a) => a.componentName),
  );
  const shared = quoted(snapshot.components.flatMap(sharedBy));
  const outside = outsideServicesIn(snapshot);
  const saved = savedIn(data);
  const losing = new Set([
    ...(data?.measured?.losing ?? []),
    ...(saved?.volumes ?? []).flatMap((v) => (v.losesAttributes ? v.app : [])),
  ]);
  const isUnknown =
    !data?.measured && !saved && apps.some((a) => a.volumes?.length);
  const less = quoted(
    apps.filter((a) => losing.has(a.id)).map((a) => a.componentName),
  );
  return [
    ...(isUnknown ? [NOT_CHECKED] : []),
    ...(less
      ? [
          `Some files of ${less} have extended attributes, access lists or capabilities of their own. The files are saved, and those are not.`,
        ]
      : []),
    ...(inMemory
      ? [
          `What ${inMemory} has is in memory only. It is not saved, and goes each time it stops.`,
        ]
      : []),
    ...(shared
      ? [
          `What was written in ${shared} is shared with others. It is not saved, and stays as it is.`,
        ]
      : []),
    ...(outside
      ? [
          `What was done at services outside is not undone. By their names, these settings are for such services: ${outside}.`,
        ]
      : []),
  ];
}
