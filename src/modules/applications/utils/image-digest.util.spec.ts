import type { V1Pod } from '@kubernetes/client-node';
import {
  digestIn,
  pinnedTo,
  pullableDigest,
  runningImages,
  sameTag,
  withoutDigest,
} from './image-digest.util';

const D1 = `sha256:${'1'.repeat(64)}`;
const D2 = `sha256:${'2'.repeat(64)}`;
const REF = 'ghcr.io/acme/shop:latest';

function pod(over: {
  imageID?: string;
  image?: string;
  phase?: string;
  leaving?: boolean;
  job?: boolean;
  createdAt?: string;
}): V1Pod {
  return {
    metadata: {
      creationTimestamp: (over.createdAt ?? '2026-12-26T10:00:00Z') as never,
      ...(over.leaving ? { deletionTimestamp: new Date() } : {}),
      ...(over.job ? { ownerReferences: [{ kind: 'Job' } as never] } : {}),
    },
    spec: {
      initContainers: [{ name: 'prepare', image: 'busybox:1' }],
      containers: [
        { name: 'helper', image: 'ghcr.io/acme/helper:3' },
        { name: 'shop', image: over.image ?? REF },
      ],
    },
    status: {
      phase: over.phase ?? 'Running',
      initContainerStatuses: [
        { name: 'prepare', imageID: `docker.io/library/busybox@${D2}` },
      ] as never,
      containerStatuses: [
        { name: 'helper', imageID: `sha256:${'9'.repeat(64)}` },
        { name: 'shop', imageID: over.imageID ?? `ghcr.io/acme/shop@${D1}` },
      ] as never,
    },
  };
}

describe('an image reference', () => {
  it('is pinned to a content and keeps its tag for whoever reads it', () => {
    expect(pinnedTo(REF, D1)).toBe(`${REF}@${D1}`);
    expect(pinnedTo(`${REF}@${D2}`, D1)).toBe(`${REF}@${D1}`);
    expect(pinnedTo(REF, null)).toBe(REF);
    expect(pinnedTo(REF, 'latest')).toBe(REF);
  });

  it('gives up the tag rather than not fitting', () => {
    const name = `ghcr.io/acme/${'x'.repeat(140)}`;
    expect(pinnedTo(`${name}:${'t'.repeat(60)}`, D1)).toBe(`${name}@${D1}`);
  });

  it('is the same tag whatever content it is pinned to', () => {
    expect(sameTag(REF, `${REF}@${D1}`)).toBe(true);
    expect(sameTag(REF, 'ghcr.io/acme/shop:2')).toBe(false);
    expect(sameTag(null, null)).toBe(false);
    expect(withoutDigest(`ghcr.io:5000/acme/shop@${D1}`)).toBe(
      `ghcr.io:5000/acme/shop@${D1}`,
    );
    expect(digestIn(`${REF}@${D1}`)).toBe(D1);
    expect(digestIn(REF)).toBeNull();
  });
});

describe('the digest an image can be pulled again by', () => {
  it.each([
    ['containerd', `ghcr.io/acme/shop@${D1}`, REF, D1],
    [
      'the old Docker form',
      `docker-pullable://ghcr.io/acme/shop@${D1}`,
      REF,
      D1,
    ],
    [
      'Docker Hub, written short',
      `docker.io/library/nginx@${D1}`,
      'nginx:1',
      D1,
    ],
    ['an image loaded on the server directly', D1, REF, null],
    [
      'the same content under another name',
      `ghcr.io/other/shop@${D1}`,
      REF,
      null,
    ],
    ['nothing yet', '', REF, null],
    ['nothing at all', undefined, REF, null],
  ])('%s', (_what, id, ref, expected) => {
    expect(pullableDigest(id, ref)).toBe(expected);
  });
});

describe('what the copies of an application run', () => {
  it('is the application’s own container, with helpers and first steps beside it', () => {
    expect(runningImages([pod({})], REF)).toEqual({
      digest: D1,
      containers: [
        { container: 'prepare', init: true, imageRef: 'busybox:1', digest: D2 },
        {
          container: 'helper',
          init: false,
          imageRef: 'ghcr.io/acme/helper:3',
          digest: null,
        },
        { container: 'shop', init: false, imageRef: REF, digest: D1 },
      ],
    });
  });

  it('leaves out copies on their way out, scheduled jobs and other images', () => {
    const other = `ghcr.io/acme/shop@${D2}`;
    const found = runningImages(
      [
        pod({ imageID: other, leaving: true }),
        pod({ imageID: other, job: true }),
        pod({ imageID: other, phase: 'Succeeded' }),
        pod({ imageID: other, image: 'ghcr.io/acme/shop:old' }),
        pod({}),
      ],
      REF,
    );
    expect(found.digest).toBe(D1);
  });

  it('is unknown, with the reason, when the copies disagree', () => {
    const found = runningImages(
      [pod({}), pod({ imageID: `ghcr.io/acme/shop@${D2}` })],
      REF,
    );
    expect(found.digest).toBeNull();
    expect(found.reason).toMatch(/do not all run/);
  });

  it('is unknown, with the reason, when nothing runs or nothing says', () => {
    expect(runningImages([], REF)).toMatchObject({
      digest: null,
      reason: expect.stringMatching(/no copy/),
    });
    expect(runningImages([pod({ imageID: D1 })], REF)).toMatchObject({
      digest: null,
      reason: expect.stringMatching(/pulled from/),
    });
  });

  it('is the content asked for when it was asked for by content', () => {
    const image = `${REF}@${D2}`;
    expect(runningImages([pod({ image })], image).digest).toBe(D2);
  });
});
