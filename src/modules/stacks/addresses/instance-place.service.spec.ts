jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import type { CopyRemap } from '../core/copy-remap.core';
import type { StackSnapshot } from '../core/stack-snapshot.core';
import { isOlder, lastSteps, versionOf } from './instance-place.core';
import { InstancePlaceService } from './instance-place.service';
import { type CopyNote, noteOf, wordsOf } from '../core/copy-notes.core';
import { codedWords } from '../testing/copy-note-words';

const node = (architecture = 'amd64', kubeletVersion = 'v1.33.4+k3s1') => ({
  status: { nodeInfo: { architecture, kubeletVersion } },
});

function world() {
  const snapshot = {
    source: { stackId: 's1', name: 'Shop', clusterId: 'c1' },
    components: [
      {
        label: 'api',
        configuration: { volumes: [] as object[], persistenceScope: 'shared' },
      },
    ],
    installs: [],
  };
  const nodes: Record<string, object[] | Error> = {
    c1: [node()],
    c2: [node()],
  };
  const classes = {
    now: [
      {
        metadata: {
          name: 'local-path',
          annotations: {
            'storageclass.kubernetes.io/is-default-class': 'true',
          },
        },
      },
    ] as object[] | Error,
  };
  const isolated = { now: true };
  const images = { refused: [] as object[], noted: [] as CopyNote[] };
  const asked: string[] = [];
  const answer = <T>(value: T | Error): T => {
    if (value instanceof Error) throw value;
    return value;
  };
  const service = new InstancePlaceService(
    {
      findOne: async ({ where }: { where: { id: string } }) =>
        nodes[where.id] && {
          id: where.id,
          name: where.id === 'c1' ? 'home' : 'lab',
          kubeconfigEncrypted: where.id,
        },
    } as never,
    {} as never,
    { isIsolated: async () => isolated.now } as never,
    {
      check: async (_s: object, _r: object, by: string) => {
        asked.push(by);
        return images;
      },
    } as never,
    {
      listNodes: async (kubeconfig: string) => answer(nodes[kubeconfig]),
      listResourcesOrThrow: async () => answer(classes.now),
    } as never,
    { decrypt: (sealed: string) => sealed } as never,
  );
  const check = async (clusterId = 'c2') => {
    const { refused, noted } = await service.check(
      snapshot as unknown as StackSnapshot,
      {
        destination: { clusterId },
        components: [],
      } as unknown as CopyRemap,
      'ann',
    );
    return { reasons: refused.map((r) => r.reason), refused, noted };
  };
  return { check, snapshot, nodes, classes, isolated, images, asked };
}

describe('an instance on another cluster', () => {
  let w: ReturnType<typeof world>;
  beforeEach(() => {
    w = world();
  });

  it('is allowed where everything it needs was seen', async () => {
    expect(await w.check()).toEqual({ reasons: [], refused: [], noted: [] });
    expect(w.asked).toEqual(['ann']);
    w.images.refused.push({ component: 'api', field: 'image', reason: 'No.' });
    w.images.noted.push(noteOf('image_by_name', 'about an image'));
    const { reasons, noted } = await w.check();
    expect([reasons, wordsOf(noted)]).toEqual([['No.'], ['about an image']]);
  });

  it('asks nothing on the cluster the stack is on already', async () => {
    w.nodes.c1 = new Error('unreachable');
    w.isolated.now = false;
    expect((await w.check('c1')).reasons).toEqual([]);
    expect(w.asked).toEqual([]);
  });

  it('is refused when either cluster does not answer or the chosen one is gone', async () => {
    w.nodes.c2 = new Error('ETIMEDOUT');
    expect((await w.check()).reasons[0]).toMatch(/cluster lab did not answer/);
    w.nodes.c2 = [];
    expect((await w.check()).reasons[0]).toMatch(/cluster lab did not answer/);
    w.nodes.c2 = [node()];
    w.nodes.c1 = new Error('ETIMEDOUT');
    expect((await w.check()).reasons[0]).toMatch(/cluster home did not answer/);
    expect((await w.check('c9')).reasons[0]).toMatch(/does not exist/);
  });

  it('is refused on an older version, going by the oldest server', async () => {
    w.nodes.c2 = [node(), node('amd64', 'v1.31.0+k3s1')];
    expect((await w.check()).reasons).toEqual([
      expect.stringContaining('lab runs version 1.31'),
    ]);
    w.nodes.c2 = [node('amd64', 'v1.34.0')];
    expect((await w.check()).reasons).toEqual([]);
    w.nodes.c2 = [node('amd64', 'unknown')];
    expect((await w.check()).reasons[0]).toMatch(
      /could not tell which version/,
    );
  });

  it('is refused where the servers are not confirmed isolated', async () => {
    w.isolated.now = false;
    expect((await w.check()).reasons).toEqual([
      expect.stringContaining('not confirmed to keep applications'),
    ]);
  });

  it('needs storage of the kind its data is kept on, only if it keeps any', async () => {
    const [{ configuration }] = w.snapshot.components;
    w.classes.now = [];
    expect((await w.check()).reasons).toEqual([]);
    configuration.volumes = [{ name: 'data' }];
    expect((await w.check()).reasons[0]).toMatch(/has no storage of the kind/);
    w.classes.now = new Error('ETIMEDOUT');
    expect((await w.check()).reasons[0]).toMatch(
      /could not make sure that lab/,
    );
    configuration.persistenceScope = 'dedicated';
    w.classes.now = [{ metadata: { name: 'local-path' } }];
    expect((await w.check()).reasons[0]).toMatch(/has no storage of the kind/);
    w.classes.now = [{ metadata: { name: 'flui-local' } }];
    expect((await w.check()).reasons).toEqual([]);
  });
});

it('compares versions by their numbers', () => {
  expect(versionOf('v1.33.4+k3s1')).toBe('1.33');
  expect(versionOf(undefined)).toBeNull();
  expect(isOlder('1.9', '1.33')).toBe(true);
  expect(isOlder('2.0', '1.33')).toBe(false);
  expect(isOlder('1.33', '1.33')).toBe(false);
});

describe('the last steps of what comes from the catalog', () => {
  const of = (authMode: string, postInstall: object[]) =>
    lastSteps({
      installs: [
        {
          label: 'files',
          authMode,
          options: {},
          definition: { manifest: { spec: { postInstall } } },
        },
      ],
    } as never);
  const inside = { name: 'admin', exec: { command: ['true'] } };

  it('go on when they only need the application and its address', () => {
    const address = {
      name: 'proxy',
      exec: { command: ['set', 'https://{{install.resolvedFqdn}}'] },
    };
    expect(of('native', [inside, address])).toEqual({ refused: [], noted: [] });
  });

  it('are refused when they need a sign-in of its own or call its public address', () => {
    const oidc = {
      name: 'oidc',
      when: { authMode: 'oidc' },
      exec: { command: ['set', '{{oidc.clientId}}'] },
    };
    expect(of('oidc', [inside, oidc]).refused[0].reason).toMatch(
      /has no sign-in of its own/,
    );
    expect(of('native', [oidc]).refused).toEqual([]);
    const call = { name: 'claim', http: { method: 'POST', path: '/setup' } };
    expect(of('native', [call]).refused[0].reason).toMatch(/public address/);
  });

  it('are said to lose their own sign-in when nothing else is needed', () => {
    const { refused, noted } = of('oidc', [inside]);
    expect(refused).toEqual([]);
    expect(codedWords(noted)[0]).toMatch(
      /does not work in a temporary instance/,
    );
  });
});
