import type { ApplicationEntity } from '../../applications/entities/application.entity';
import { resourceName } from '../../applications/services/scheduled-job-mapping.util';
import type {
  CopyDestination,
  DestinationWorld,
  CopyAnswers,
  PlannedComponent,
  CopyRemap,
} from './copy-remap.types';
import { sharedFor } from './copy-shared.core';
import { planOutside, planVariables } from './copy-answers.core';
import {
  refuseUnresolved,
  clashesOf,
  portRefusals,
} from './copy-refusals.core';
import { describe } from './remap-notes.core';
import { objectNames } from './copy-objects.core';
import type { ChosenVersion } from './copy-versions.core';
import { instanceSlug } from './stack-instance-names.core';
import { CopyRefusal, StackSnapshot } from './stack-snapshot.core';
import { type CopyNote } from './copy-notes.core';

export type * from './copy-remap.types';
export { holesIn, nameFor, sharedServices } from './copy-shared.core';

const LONGEST_TITLE = 255;

const byName = <T extends { component: string }>(a: T, b: T) =>
  a.component.localeCompare(b.component);

/**
 * From what a stack is to what its copy will be, name by name. It decides and
 * reads nothing else: no secret goes in and none comes out.
 */
export function remapStack(
  snapshot: StackSnapshot,
  destination: CopyDestination,
  versions: ChosenVersion[],
  world: DestinationWorld,
  answers: CopyAnswers = {},
): CopyRemap {
  const { code } = destination;
  const refused: CopyRefusal[] = [...snapshot.refused];
  const noted: CopyNote[] = [];
  const sharing = sharedFor(snapshot, destination, world.chosen);
  refused.push(...sharing.refused);

  // Two applications of one repository, branch and name are one to a deploy.
  const titled = (title: string) =>
    destination.kind === 'clone'
      ? `${title.slice(0, LONGEST_TITLE - code.length - 1)}-${code}`
      : title;

  const components = snapshot.components.map((source): PlannedComponent => {
    const slug = instanceSlug(source.name, code);
    const jobs = source.jobs.map(({ name }) => ({
      name,
      resourceName: resourceName({ slug } as ApplicationEntity, name),
    }));
    const { volumes, workloadKind } = source.configuration as Pick<
      ApplicationEntity,
      'volumes' | 'workloadKind'
    >;
    return {
      source,
      slug,
      title: titled(source.title),
      version:
        versions.find((v) => v.applicationId === source.applicationId) ?? null,
      objects: objectNames(
        { slug, workloadKind, volumes, pooled: !!source.pooler },
        jobs.map((j) => j.resourceName),
      ),
      variables: [],
      jobs,
      addresses: source.addresses.map(({ host, path }) => ({
        from: host,
        host: destination.addresses?.[host.toLowerCase()] ?? null,
        path,
      })),
    };
  });
  const remap: CopyRemap = {
    destination,
    components,
    installs: snapshot.installs.map(({ id, name, label, title }) => ({
      id,
      name,
      label,
      title: titled(title),
      slug: instanceSlug(name, code),
    })),
    shared: sharing.shared,
    generated: [],
    needed: [],
    toConfirm: [],
    copiedAsIs: [],
    afterAddress: [],
    noted,
    refused,
    clashes: clashesOf(components, snapshot, destination, world),
    carriesSourceKeys: false,
  };
  planVariables(snapshot, remap, answers);
  planOutside(remap, answers);
  refuseUnresolved(snapshot, remap);
  refused.push(...portRefusals(components, destination, world));
  describe(snapshot, remap);
  for (const list of [
    remap.generated,
    remap.needed,
    remap.toConfirm,
    remap.copiedAsIs,
  ]) {
    (list as Array<{ component: string }>).sort(byName);
  }
  return remap;
}
