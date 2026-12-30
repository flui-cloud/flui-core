jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import type { InspectedImage } from '../../applications/promotion/image-inspection.service';
import { fluiImageName } from '../../flui-registry/registry-image';
import { imagesOf, manifestOf } from '../core/copy-images.core';
import { CopyImagesService } from './copy-images.service';
import { codedWords } from '../testing/copy-note-words';

const digest = (letter: string) => `sha256:${letter.repeat(64)}`;

function world() {
  const source = {
    applicationId: 'app-1',
    label: 'api',
    configuration: { sourceType: 'git_build' },
    image: {
      ref: 'ghcr.io/acme/shop:1',
      digest: digest('a') as string | null,
      containers: [] as object[],
      registryHost: 'registry.example.org' as string | null,
    },
  };
  const node = (architecture: string | null, takesNewApps = true) => ({
    architecture,
    takesNewApps,
  });
  const nodes: Record<string, object[] | null> = {
    c1: [node('x86')],
    c2: [node('x86')],
  };
  const image = {
    now: { state: 'found', architectures: ['x86'] } as InspectedImage,
  };
  const asked: unknown[][] = [];
  const service = new CopyImagesService(
    {
      onFluiRegistry: async (...args: unknown[]) => {
        asked.push(['own', ...args]);
        return image.now;
      },
      asPulledBy: async (...args: unknown[]) => {
        asked.push(args);
        return image.now;
      },
    } as never,
    {
      liveNodeFacts: async (id: string) =>
        nodes[id] && new Map(nodes[id].map((n, i) => [`n${i}`, n])),
    } as never,
    { applications: async () => [] } as never,
  );
  const check = async (clusterId = 'c2') => {
    const { refused, noted } = await service.check(
      { source: { name: 'Shop', clusterId: 'c1' } } as never,
      {
        components: [{ source, version: null }] as never,
        destination: { clusterId },
      },
      'ann',
    );
    return { refused, reasons: refused.map((r) => r.reason), noted };
  };
  return { check, source, node, nodes, image, asked };
}

describe('the images of a copy on another cluster', () => {
  let w: ReturnType<typeof world>;
  beforeEach(() => {
    w = world();
  });

  it('are asked for with the access of whoever asks for the copy, not of the owner', async () => {
    expect(await w.check()).toEqual({ refused: [], reasons: [], noted: [] });
    expect(w.asked).toEqual([
      [
        { sourceType: 'git_build', userId: 'ann' },
        'ghcr.io/acme/shop:1',
        digest('a'),
      ],
    ]);
  });

  it('are not asked about next to the original', async () => {
    expect((await w.check('c1')).refused).toEqual([]);
    expect(w.asked).toEqual([]);
  });

  it('are refused, saying what to do, when they are private and that person cannot read them', async () => {
    w.image.now = { state: 'denied' };
    const { refused } = await w.check();
    expect(refused[0].component).toBe('api');
    expect(refused[0].reason).toContain('flui integration ghcr-pat set');
    w.source.image.ref = 'acme/shop:1';
    expect((await w.check()).reasons[0]).not.toContain('GitHub');
  });

  it('have to run on every kind of server that takes applications there', async () => {
    w.nodes.c2 = [w.node('x86'), w.node('arm')];
    expect((await w.check()).refused).toEqual([
      {
        component: 'api',
        field: 'image',
        reason:
          'Its image runs on x86 servers, and the other cluster has Arm ones.',
      },
    ]);
    w.image.now = { state: 'found', architectures: ['x86', 'arm'] };
    expect((await w.check()).reasons).toEqual([]);
    w.image.now = { state: 'found', architectures: ['x86'] };
    w.nodes.c2 = [w.node('x86'), w.node('arm', false)];
    expect((await w.check()).reasons).toEqual([]);
  });

  it('are refused where the servers do not say what they are', async () => {
    for (const nodes of [null, [w.node(null)], [w.node('x86'), w.node(null)]]) {
      w.nodes.c2 = nodes;
      expect((await w.check()).reasons[0]).toMatch(/could not tell/);
    }
    w.nodes.c2 = [w.node('x86', false)];
    expect((await w.check()).reasons[0]).toMatch(/No server/);
  });

  it.each([
    [{ state: 'gone' }, /not in the registry any more/],
    [{ state: 'no-answer' }, /did not answer/],
  ] as Array<[InspectedImage, RegExp]>)(
    'are refused when the registry says %j',
    async (state, reason) => {
      w.image.now = state;
      expect((await w.check()).reasons).toEqual([
        expect.stringMatching(reason),
      ]);
    },
  );

  it.each([
    [{ state: 'not-asked', registry: 'quay.io' }, /quay.io/],
    [{ state: 'found', architectures: [] }, /does not say/],
  ] as Array<[InspectedImage, RegExp]>)(
    'go on with a note for %j, only between servers of one kind',
    async (state, note) => {
      w.image.now = state;
      const same = await w.check();
      expect(same.reasons).toEqual([]);
      expect(codedWords(same.noted)).toEqual([expect.stringMatching(note)]);
      w.nodes.c2 = [w.node('arm')];
      expect((await w.check()).reasons).toHaveLength(1);
      w.nodes = Object.assign(w.nodes, { c1: null, c2: [w.node('x86')] });
      expect((await w.check()).reasons).toHaveLength(1);
    },
  );

  it('are asked for on the registry of Flui as those of the original', async () => {
    w.source.image.ref = 'registry.example.org/apps/app-1:1';
    await w.check();
    expect(w.asked).toEqual([['own', 'app-1', digest('a')]]);
  });

  it('are asked for by name when nothing more is known, and it is said', async () => {
    w.source.image.containers = [
      { container: 'wait', init: true, imageRef: 'busybox:1.36', digest: null },
    ];
    const { reasons, noted } = await w.check();
    expect(reasons).toEqual([]);
    expect(w.asked[1].slice(1)).toEqual(['busybox:1.36', '1.36']);
    expect(codedWords(noted)).toEqual([
      expect.stringMatching(/"api" only by its name, busybox:1.36/),
    ]);
  });

  it('are told about once, however many of one application come from there', async () => {
    w.source.image.containers = [
      {
        container: 'beside',
        imageRef: 'quay.io/acme/beside:1',
        digest: digest('b'),
      },
    ];
    w.image.now = { state: 'not-asked', registry: 'quay.io' } as InspectedImage;
    const { noted } = await w.check();
    expect(w.asked).toHaveLength(2);
    expect(codedWords(noted)).toEqual([
      expect.stringMatching(/does not ask quay\.io .* of "api"/),
    ]);
  });

  it('looks for one of a preview among the previews, and for no other application', async () => {
    const refs = ['app-1', 'app-1-previews', 'app-2-previews'].map((images) =>
      fluiImageName('registry.example.org', images),
    );
    for (const ref of refs) {
      w.source.image.ref = `${ref}:1`;
      await w.check();
    }
    expect(w.asked.map(([kind, images]) => [kind, images])).toEqual([
      ['own', 'app-1'],
      ['own', 'app-1-previews'],
      ['own', 'app-1'],
    ]);
  });

  it('looks on the registry of Flui for a preview, though the releases are on another', async () => {
    w.source.image.registryHost = null;
    w.source.image.ref = `${fluiImageName('registry.example.org', 'app-1-previews')}:1`;
    await w.check();
    w.source.image.ref = `${fluiImageName('registry.example.org', 'app-2-previews')}:1`;
    await w.check();
    expect(w.asked.map(([kind]) => kind)).toEqual([
      'own',
      expect.objectContaining({ sourceType: 'git_build' }),
    ]);
  });
});

it('looks at the version asked for, and at what starts beside it', () => {
  const image = {
    ref: 'ghcr.io/acme/shop:1',
    digest: digest('a'),
    containers: [
      { imageRef: 'ghcr.io/acme/shop:1', digest: digest('a') },
      { imageRef: 'busybox:1', digest: digest('b') },
    ],
  };
  const of = (version: object | null) =>
    imagesOf({ source: { image }, version } as never).map((i) => i.ref);
  expect(of(null)).toEqual(['ghcr.io/acme/shop:1', 'busybox:1']);
  expect(
    of({
      from: 'build',
      image: { ref: 'ghcr.io/acme/shop:2', digest: digest('c') },
    }),
  ).toEqual(['ghcr.io/acme/shop:2', 'busybox:1']);
});

it.each([
  ['busybox', 'latest'],
  ['localhost:5000/shop', 'latest'],
  ['localhost:5000/shop:2', '2'],
  [`shop:2@${digest('d')}`, digest('d')],
])('asks about %s as %s', (ref, manifest) => {
  expect(manifestOf({ ref, digest: null })).toBe(manifest);
});
