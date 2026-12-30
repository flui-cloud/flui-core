import type { InspectedImage } from '../../applications/promotion/image-inspection.service';
import { repositoryOf } from '../../../common/utils/image-repository';
import type { ServerArchitecture } from '../../providers/core/catalogue/server-architecture';
import type { PlannedComponent } from './copy-remap.core';

export interface NeededImage {
  ref: string;
  digest: string | null;
}

/** Everything a component starts: what it is made of now, or the version asked for beside what comes with it. */
export function imagesOf({
  source: { image },
  version,
}: Pick<PlannedComponent, 'source' | 'version'>): NeededImage[] {
  const main =
    version && version.from !== 'current'
      ? version.image
      : image.ref && { ref: image.ref, digest: image.digest };
  const beside = (image.containers ?? [])
    .filter((c) => c.digest !== image.digest || c.digest === null)
    .map(({ imageRef, digest }) => ({ ref: imageRef, digest }));
  const all = [...(main ? [main] : []), ...beside];
  return [...new Map(all.map((i) => [i.digest ?? i.ref, i])).values()];
}

/** What a registry is asked for: the exact image, or what its name means today when that is all there is. */
export function manifestOf({ ref, digest }: NeededImage): string {
  if (digest) return digest;
  const [name, pinned] = ref.split('@');
  return pinned ?? /:([^/:]+)$/.exec(name)?.[1] ?? 'latest';
}

export const isExact = ({ ref, digest }: NeededImage): boolean =>
  !!digest || ref.includes('@');

const named = (kinds: ServerArchitecture[]): string =>
  kinds.map((kind) => (kind === 'arm' ? 'Arm' : kind)).join(' and ');

/** Why an image cannot run on every server of a cluster that takes applications; null when it can. */
export function imageRefusal(
  image: InspectedImage,
  {
    ref,
    cluster,
    servers,
    sameKind,
  }: {
    ref: string;
    cluster: string;
    servers: ServerArchitecture[];
    /** The servers of the original are all of the one kind there is there too. */
    sameKind: boolean;
  },
): string | null {
  switch (image.state) {
    case 'denied':
      return repositoryOf(ref).startsWith('ghcr.io/')
        ? `Its image is private. ${cluster} would download it with the GitHub access of whoever asks for the copy, and that cannot read it. Add a GitHub token that can (\`flui integration ghcr-pat set\`), or make the copy on the cluster of the original.`
        : `The registry of its image does not let ${cluster} download it. Make the copy on the cluster of the original, or choose another version.`;
    case 'gone':
      return `Its image is not in the registry any more, so ${cluster} cannot download it. Release the original again, or choose another version for it.`;
    case 'no-answer':
      return `The registry of its image did not answer, so Flui could not make sure that ${cluster} can run it. Try again in a few minutes.`;
    case 'not-asked':
      return sameKind
        ? null
        : `Flui cannot ask ${image.registry} which servers its image runs on, and those of ${cluster} are not of the same kind as the ones it runs on now.`;
    case 'found': {
      if (!image.architectures.length) {
        return sameKind
          ? null
          : `Its image does not say which servers it runs on, and those of ${cluster} are not of the same kind as the ones it runs on now.`;
      }
      const lacking = servers.filter((s) => !image.architectures.includes(s));
      return lacking.length
        ? `Its image runs on ${named(image.architectures)} servers, and ${cluster} has ${named(lacking)} ones.`
        : null;
    }
  }
}
