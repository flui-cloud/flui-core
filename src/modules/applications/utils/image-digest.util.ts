import type { V1Pod } from '@kubernetes/client-node';
import { repositoryOf } from '../../../common/utils/image-repository';

const DIGEST = /^sha256:[0-9a-f]{64}$/;
const LONGEST_REF = 255;

/** A multi-platform image and its parts are pushed within seconds of each other. */
export const PLATFORM_CHILD_WINDOW_MS = 10_000;

export function digestIn(imageRef: string | null | undefined): string | null {
  if (!imageRef) return null;
  const rest = imageRef.slice(imageRef.lastIndexOf('@') + 1);
  return DIGEST.test(rest) ? rest : null;
}

/** `shop:1@sha256:…` → `shop:1`. A reference with no tag has nothing else to go by and stays whole. */
export function withoutDigest(imageRef: string): string {
  const at = imageRef.indexOf('@');
  if (at < 0) return imageRef;
  const name = imageRef.slice(0, at);
  return name.lastIndexOf(':') > name.lastIndexOf('/') ? name : imageRef;
}

/** `shop:1@sha256:…` → `1`. */
export function tagOf(imageRef: string): string {
  const name = imageRef.split('@')[0];
  return name.slice(name.lastIndexOf(':') + 1);
}

export function sameTag(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  return !!a && !!b && withoutDigest(a) === withoutDigest(b);
}

/** The reference that keeps meaning this content when its tag moves. The tag stays, for whoever reads it. */
export function pinnedTo(
  imageRef: string,
  digest: string | null | undefined,
): string {
  if (!digest || !DIGEST.test(digest)) return imageRef;
  const name = imageRef.split('@')[0];
  const withTag = `${name}@${digest}`;
  if (withTag.length <= LONGEST_REF) return withTag;
  const colon = name.lastIndexOf(':');
  const bare = colon > name.lastIndexOf('/') ? name.slice(0, colon) : name;
  return `${bare}@${digest}`;
}

/**
 * The digest a container's image can be pulled again by. What the server
 * reports is not always one: an image loaded onto the server directly has only
 * the identifier of its configuration, and one pushed under two names may be
 * reported under the other.
 */
export function pullableDigest(
  imageID: string | null | undefined,
  imageRef: string,
): string | null {
  const id = (imageID ?? '').replace(/^docker-pullable:\/\//, '');
  const at = id.lastIndexOf('@');
  if (at <= 0) return null;
  if (repositoryOf(id) !== repositoryOf(imageRef)) return null;
  return digestIn(id);
}

export interface ContainerImage {
  container: string;
  /** It ran before the application started. */
  init: boolean;
  imageRef: string;
  digest: string | null;
}

export interface RunningImages {
  digest: string | null;
  containers: ContainerImage[];
  /** Why there is no digest. */
  reason?: string;
}

/** What the copies of an application really run, once a release has settled. */
export function runningImages(pods: V1Pod[], imageRef: string): RunningImages {
  const running = pods
    .filter(
      (pod) =>
        !pod.metadata?.deletionTimestamp &&
        pod.status?.phase === 'Running' &&
        !pod.metadata?.ownerReferences?.some((o) => o.kind === 'Job'),
    )
    .map((pod) => ({ pod, containers: containersOf(pod) }))
    .filter(({ containers }) =>
      containers.some((c) => !c.init && c.imageRef === imageRef),
    )
    .sort((a, b) => createdAt(b.pod) - createdAt(a.pod));
  if (running.length === 0) {
    const digest = digestIn(imageRef);
    return digest
      ? { digest, containers: [] }
      : { digest, containers: [], reason: 'no copy of it was running' };
  }

  const digests = new Set<string | null>();
  for (const { containers } of running) {
    const main = containers.find((c) => !c.init && c.imageRef === imageRef);
    digests.add(main.digest);
  }
  const [{ containers }] = running;
  const asked = digestIn(imageRef);
  if (asked) return { digest: asked, containers };
  if (digests.size > 1) {
    return {
      digest: null,
      containers,
      reason: 'its copies do not all run the same image',
    };
  }
  const [digest] = digests;
  return digest
    ? { digest, containers }
    : {
        digest: null,
        containers,
        reason: 'the server does not say where its image can be pulled from',
      };
}

function containersOf(pod: V1Pod): ContainerImage[] {
  const read = (
    init: boolean,
    declared: Array<{ name: string; image?: string }> = [],
    statuses: Array<{ name: string; imageID?: string }> = [],
  ): ContainerImage[] =>
    declared.map(({ name, image }) => ({
      container: name,
      init,
      imageRef: image ?? '',
      digest:
        digestIn(image) ??
        pullableDigest(
          statuses.find((s) => s.name === name)?.imageID,
          image ?? '',
        ),
    }));
  return [
    ...read(true, pod.spec?.initContainers, pod.status?.initContainerStatuses),
    ...read(false, pod.spec?.containers, pod.status?.containerStatuses),
  ];
}

function createdAt(pod: V1Pod): number {
  return new Date(pod.metadata?.creationTimestamp ?? 0).getTime();
}
