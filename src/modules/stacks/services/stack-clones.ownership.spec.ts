jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));

import { readStoredOverrides } from '../../applications/utils/deploy-overrides.util';
import {
  ALICE,
  BOB,
  CloneWorld,
  OTHER_PROJECT,
  cloneWorld,
} from '../testing/clone-world';
import { STACK_ID, id } from '../testing/stack-copy-world';

const GATEWAY = 'flui.endpoint.gateway';
const SPEC = 'flui.endpoint.spec';
const RULES = {
  auth: { sso: true, minRole: 'viewer' },
  rateLimit: { average: 10, burst: 20 },
  allowIps: ['203.0.113.0/24'],
};

const notesOf = async (w: CloneWorld) =>
  (
    await w.service.plan(ALICE, w.projectId, STACK_ID, { name: 'Shop two' })
  ).notes.join('\n');
const endpointOf = (w: CloneWorld) => w.tables.endpoints[0];
const addressOf = (w: CloneWorld, more: object) =>
  w.tables.endpoints.push({ ...endpointOf(w), id: id(79), ...more } as never);
const original = (w: CloneWorld) => w.tables.apps.find((a) => a.id === id(11));

describe('a protected application in a permanent copy', () => {
  it('is recorded with the rules its new address is created with', async () => {
    const w = cloneWorld();
    endpointOf(w).gatewayConfig = RULES as never;
    expect(await notesOf(w)).toMatch(
      /has the access rules of the original from the first moment: "api"/,
    );
    await w.clone();
    expect(w.appOf('api')).toMatchObject({
      exposure: 'public',
      metadata: { [GATEWAY]: RULES },
    });
  });

  it('keeps to the only path the original answers on', async () => {
    const w = cloneWorld();
    Object.assign(endpointOf(w), {
      routePath: '/hooks',
      gatewayConfig: { path: '/hooks' },
    });
    await w.clone();
    expect(w.appOf('api').metadata[GATEWAY]).toEqual({ path: '/hooks' });
  });

  it.each<[string, (w: CloneWorld) => void, RegExp]>([
    [
      'when nothing there can ask people to sign in',
      (w) => {
        endpointOf(w).gatewayConfig = RULES as never;
        w.signIn.address = undefined;
      },
      /install the Flui Auth Proxy there first/,
    ],
    [
      'when its addresses are not protected alike',
      (w) => {
        endpointOf(w).gatewayConfig = RULES as never;
        addressOf(w, { fqdn: 'open.example.com', gatewayConfig: null });
      },
      /do not have the same access rules/,
    ],
    [
      'when its list of IP addresses cannot be applied',
      (w) => {
        endpointOf(w).gatewayConfig = { allowIps: ['office'] } as never;
      },
      /entries that are not valid/,
    ],
  ])('starts only inside %s, and the plan says so', async (_w, given, why) => {
    const w = cloneWorld();
    given(w);
    const notes = await notesOf(w);
    expect(notes).toMatch(/"api" starts reachable only from inside/);
    expect(notes).toMatch(why);
    expect(notes).not.toMatch(/Reachable from the internet in the copy too/);
    await w.clone();
    const { exposure, metadata } = w.appOf('api');
    expect(exposure).toBe('internal');
    // Or the next release would make it public again, as its manifest says.
    expect(readStoredOverrides(metadata)).toEqual({ exposure: 'internal' });
    expect(original(w).exposure).toBe('public');
  });

  it('is open where the original is open', async () => {
    const w = cloneWorld();
    endpointOf(w).gatewayConfig = {} as never;
    addressOf(w, { fqdn: 'www.example.com' });
    expect(await notesOf(w)).toMatch(/internet in the copy too.*"api"/);
    await w.clone();
    expect(w.appOf('api').exposure).toBe('public');
    expect(w.appOf('api').metadata).not.toHaveProperty(GATEWAY);
  });
});

describe('where a permanent copy has no address', () => {
  it('keeps the choice of having none, and never the name', async () => {
    const w = cloneWorld();
    original(w).metadata = {
      [SPEC]: JSON.stringify({ auto: false, fqdn: 'shop.example.com' }),
    };
    const notes = await notesOf(w);
    expect(notes).not.toMatch(/Reachable from the internet in the copy too/);
    expect(notes).toMatch(/at none in the copy until you give it one: "api"/);
    await w.clone();
    expect(JSON.parse(w.appOf('api').metadata[SPEC])).toEqual({ auto: false });
  });

  it('keeps nothing of an address of its own', async () => {
    const w = cloneWorld();
    original(w).metadata = { [SPEC]: '{"fqdn":"shop.example.com"}' };
    await w.clone();
    expect(w.appOf('api').metadata).not.toHaveProperty(SPEC);
  });

  it('says it of the applications from the catalog', async () => {
    const w = cloneWorld();
    w.tables.endpoints.splice(1);
    expect(await notesOf(w)).toMatch(
      /from the catalog have no public address in a copy until you add one: "umami-umami"/,
    );
  });
});

describe('whose a permanent copy is', () => {
  it('belongs to who asks for it, with that person’s own connection to the repository', async () => {
    const w = cloneWorld();
    await w.clone({ projectId: OTHER_PROJECT });
    expect(new Set(w.own().map((a) => a.userId))).toEqual(
      new Set([ALICE.userId]),
    );
    const { stackId } = w.appOf('api');
    const installs = w.tables.installs.filter((i) => i.stackId === stackId);
    expect(installs.length).toBeGreaterThan(0);
    for (const install of installs) {
      expect(install).toMatchObject({
        userId: ALICE.userId,
        userEmail: 'alice@example.com',
      });
    }
    expect(w.appOf('api').sourceConfig).toMatchObject({ repositoryId: id(91) });
    expect(w.registry.asked).toEqual([ALICE.userId]);
    expect(original(w)).toMatchObject({
      userId: BOB,
      sourceConfig: { repositoryId: id(90) },
    });
  });

  it('is of whoever asks also when the original is of a guest', async () => {
    const w = cloneWorld();
    w.guests.push({
      userId: BOB,
      projectId: id(77),
      state: 'ACTIVE',
      expiresAt: new Date(Date.now() + 1000),
    });
    await w.clone();
    expect(w.own().some((a) => a.userId === BOB)).toBe(false);
    await w.drive();
    expect(w.cloneRow().cloning).toBeNull();
  });

  it.each<[string, (w: CloneWorld) => void, RegExp]>([
    [
      'has not connected the repository',
      (w) => void w.connections.pop(),
      /api.*you have not connected the repository acme\/shop to Flui\. Connect it with your own GitHub account/,
    ],
    [
      'can no longer read it',
      (w) => void w.shutOut.add(ALICE.userId),
      /api.*your GitHub account cannot read the repository acme\/shop/,
    ],
  ])('is refused to who %s, and writes nothing', async (_w, given, message) => {
    const w = cloneWorld();
    given(w);
    const plan = await w.service.plan(ALICE, w.projectId, STACK_ID, {
      name: 'Shop two',
    });
    expect(plan.possible).toBe(false);
    const rows = w.tables.apps.length;
    await expect(w.clone()).rejects.toThrow(message);
    expect(w.tables.apps).toHaveLength(rows);
    expect(w.cloneRow()).toBeUndefined();
  });

  it('is refused to who cannot download a private image, by name', async () => {
    const w = cloneWorld();
    w.registry.isPrivate = true;
    // Built once, with no repository behind it any more.
    delete (original(w).sourceConfig as { repositoryId?: string }).repositoryId;
    w.shutOut.add(ALICE.userId);
    await expect(w.clone()).rejects.toThrow(
      /api, image: The image is private.*Connect one that can read it/,
    );
    expect(w.cloneRow()).toBeUndefined();
  });

  it('asks nothing about images its owner already downloads there', async () => {
    const w = cloneWorld();
    original(w).userId = ALICE.userId;
    Object.assign(w.connections[0], { userId: ALICE.userId });
    await w.clone();
    expect(w.registry.asked).toEqual([]);
  });
});
