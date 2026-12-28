import { ApplicationEntity } from '../../applications/entities/application.entity';
import { CopyRemap } from './copy-remap.types';
import { CopyManifests, detectReferences } from './copy-detector.core';
import { CopyRefusal, StackSnapshot, hostOf } from './stack-snapshot.core';
import { SharedDependencyOnCopy } from '../entities/stack.entity';

/** The references to the source left in what is about to be applied, told from what the copy may name. */
export function referencesLeft(
  snapshot: StackSnapshot,
  remap: CopyRemap,
  manifests: CopyManifests[],
  {
    others,
    readable,
    servers,
  }: {
    others: ApplicationEntity[];
    readable: ReadonlySet<string>;
    servers: string[];
  },
): CopyRefusal[] {
  const { destination } = remap;
  const slugs = [...remap.components, ...remap.installs].map((c) => c.slug);
  return detectReferences(manifests, {
    source: snapshot.names,
    others: others
      .filter((a) => !slugs.includes(a.slug))
      .map(({ id, name, slug, k8sNamespace }) => ({
        id,
        label: name,
        name,
        slug,
        namespace: k8sNamespace,
        readable: readable.has(id),
      })),
    own: { namespace: destination.namespace, slugs },
    shared: [
      ...remap.shared,
      ...snapshot.shared.filter(
        (d) =>
          d.onCopy === SharedDependencyOnCopy.SHARE &&
          d.application?.clusterId === destination.clusterId,
      ),
    ].flatMap(({ name, application }) =>
      application ? [{ name, ...pick(application) }] : [],
    ),
    sharedHosts: remap.shared.flatMap(({ address }) => {
      const host = address && hostOf(address);
      return host ? [host] : [];
    }),
    servers,
  });
}

const pick = ({
  slug,
  namespace,
  ports,
}: {
  slug: string;
  namespace: string;
  ports: number[];
}) => ({ slug, namespace, ports });
