jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jose', () => ({}));
const turn = { free: true, order: [] as string[] };
jest.mock('../../common/leadership/take-turns', () => ({
  takeTurn: async (_db: object, name: string, work: () => unknown) => {
    if (!turn.free) return { ran: false };
    turn.order.push(`in ${name}`);
    const result = await work();
    turn.order.push('out');
    return { ran: true, result };
  },
}));

import { RevisionRecordService } from './revision-record.service';

const D1 = `sha256:${'1'.repeat(64)}`;
const D2 = `sha256:${'2'.repeat(64)}`;
const REF = 'ghcr.io/acme/shop:v1';
const HOST = 'api.example.test';

const pod = (imageID = `ghcr.io/acme/shop@${D1}`) => ({
  metadata: {},
  spec: { containers: [{ name: 'shop', image: REF }] },
  status: { phase: 'Running', containerStatuses: [{ name: 'shop', imageID }] },
});

function setup(
  options: {
    app?: object;
    pods?: () => object[];
    build?: object | null;
    target?: object;
    unread?: number;
    claimed?: boolean;
  } = {},
) {
  const app = {
    id: 'a1',
    name: 'shop',
    slug: 'shop',
    clusterId: 'c1',
    k8sNamespace: 'p-web',
    currentRevisionId: 'r1',
    desiredImageGeneration: 4,
    env: [{ name: 'KEY', value: 'plain-secret', secret: true }],
    configFiles: [{ path: '/c', content: 'password=hunter2' }],
    ...options.app,
  };
  const listPodsByLabel = jest.fn(
    async (_kc: string, _ns: string, _selector: string) =>
      (options.pods ?? (() => [pod()]))(),
  );
  const revisions = {
    findUnreadImages: jest.fn(async () =>
      Array.from({ length: options.unread ?? 1 }, (_, i) => ({
        revisionId: 'r1',
        applicationId: `a${i + 1}`,
        reads: 2,
      })),
    ),
    claimImageRead: jest.fn(async () => options.claimed ?? true),
    recordImageRead: jest.fn(async () => true),
    forgetConfigurations: jest.fn(async () => 0),
    findById: jest.fn(async () => ({ imageRef: REF })),
    findByApplicationIdAndRevisionNumber: jest.fn(
      async () => options.target ?? null,
    ),
    sealedConfigurationOf: jest.fn(async (): Promise<string | null> => null),
    findImagesToKeep: jest.fn(async () => [
      { imageRef: `${HOST}/apps/a1:abc`, imageDigest: D1 },
      { imageRef: `${HOST}/apps/a1:old`, imageDigest: null },
      { imageRef: 'nginx:1', imageDigest: null },
    ]),
  };
  const builds = {
    findOne: jest.fn(async (_query: object) => options.build ?? null),
  };
  const registry = {
    versionsKept: 3,
    hold: jest.fn(),
    digestOfTag: jest.fn(async (): Promise<string | null> => D1),
    heldDigestOfTag: jest.fn(async (): Promise<string | null> => D2),
  };
  const encryption = {
    encrypt: (v: string) => `sealed:${Buffer.from(v).toString('base64')}`,
    decrypt: (v: string) =>
      v.startsWith('sealed:')
        ? Buffer.from(v.slice(7), 'base64').toString()
        : v,
  };
  const service = new RevisionRecordService(
    {
      findOne: async () => app,
      find: async () => [app],
      manager: { connection: {} },
    } as never,
    builds as never,
    { findOne: async () => ({ kubeconfigEncrypted: 'kc' }) } as never,
    revisions as never,
    { listPodsByLabel } as never,
    encryption as never,
    registry as never,
  );
  return { service, app, revisions, builds, registry, listPodsByLabel };
}

const released = { imageRef: REF, kubeconfig: 'kc' };

describe('what a release leaves on its revision', () => {
  it('is the exact image, its build and the whole configuration, never in clear', async () => {
    const t = setup({ build: { id: 'b1', commitSha: 'c0ffee' } });
    const facts = await t.service.of(t.app as never, released);
    expect(facts).toMatchObject({
      imageDigest: D1,
      buildId: 'b1',
      commitSha: 'c0ffee',
    });
    expect(facts.configurationSealed).toBeTruthy();
    expect(JSON.stringify(facts)).not.toMatch(/hunter2|plain-secret/);
    t.revisions.sealedConfigurationOf.mockResolvedValue(
      facts.configurationSealed!,
    );
    expect(await t.service.configurationAt('r1')).toMatchObject({
      configFiles: t.app.configFiles,
      env: t.app.env,
    });
  });

  it('is never a reason for a deploy to fail', async () => {
    const t = setup({
      pods: () => {
        throw new Error('cluster away');
      },
    });
    t.builds.findOne.mockRejectedValue(new Error('no database'));
    const facts = await t.service.of(t.app as never, released);
    expect(facts.imageDigest).toBeNull();
    expect(facts.configurationSealed).toBeTruthy();
  });

  it('finds the build of an image pinned to its content, too', async () => {
    const t = setup({ build: { id: 'b1' } });
    await t.service.of(t.app as never, {
      ...released,
      imageRef: `${REF}@${D1}`,
    });
    expect(t.builds.findOne).toHaveBeenCalledWith(
      expect.objectContaining({
        where: [
          expect.objectContaining({ applicationId: 'a1', imageRef: REF }),
          expect.objectContaining({ applicationId: 'a1', imageDigest: D1 }),
        ],
      }),
    );
  });

  it('takes the build of the version a rollback went back to', async () => {
    const t = setup({
      target: { buildId: 'old', commitSha: '01d' },
      build: { id: 'newer', commitSha: 'new' },
    });
    const facts = await t.service.of(t.app as never, {
      ...released,
      rolledBackTo: 2,
    });
    expect(facts).toMatchObject({ buildId: 'old', commitSha: '01d' });
  });
});

describe('releases made before images were recorded', () => {
  it('are read once from the running copies', async () => {
    const t = setup();
    await t.service.readMissing();
    expect(t.revisions.recordImageRead).toHaveBeenCalledWith(
      'r1',
      expect.objectContaining({ imageDigest: D1 }),
      t.app,
    );
  });

  it('count the attempt they were read at, so two copies do not make the same one', async () => {
    const t = setup();
    await t.service.readMissing();
    expect(t.revisions.claimImageRead).toHaveBeenCalledWith('r1', 2);
  });

  it('are left to the copy of the API that got there first', async () => {
    const t = setup({ claimed: false });
    await t.service.readMissing();
    expect(t.listPodsByLabel).not.toHaveBeenCalled();
  });

  it('stay unknown when the cluster does not answer, at the cost of one wait', async () => {
    const t = setup({
      unread: 5,
      pods: () => {
        throw new Error('timed out');
      },
    });
    await t.service.readMissing();
    expect(t.listPodsByLabel).toHaveBeenCalledTimes(1);
    expect(t.revisions.claimImageRead).toHaveBeenCalledTimes(1);
    expect(t.revisions.recordImageRead).not.toHaveBeenCalled();
  });

  it('are read a few at a time', async () => {
    const t = setup();
    await t.service.readMissing();
    expect(t.revisions.findUnreadImages).toHaveBeenCalledWith(10);
  });
});

describe('the images held in the instance’s registry', () => {
  it('are the application’s own, by content where it is known', async () => {
    const t = setup({ app: { imageRegistryHost: HOST } });
    await t.service.holdImages(t.app as never);
    expect(t.registry.hold).toHaveBeenCalledWith('a1', [D1, 'old']);
  });

  it('are nobody’s business when the images are elsewhere', async () => {
    const t = setup();
    await t.service.holdImages(t.app as never);
    expect(t.registry.hold).not.toHaveBeenCalled();
  });

  it('are chosen and held in one turn, so a pass that read them earlier does not let go of a newer release’s', async () => {
    const t = setup({ app: { imageRegistryHost: HOST } });
    turn.order = [];
    t.revisions.findImagesToKeep.mockImplementation(async () => {
      turn.order.push('read');
      return [];
    });
    t.registry.hold.mockImplementation(async () => turn.order.push('hold'));
    await t.service.holdImages(t.app as never);
    expect(turn.order).toEqual([
      'in application-images:a1',
      'read',
      'hold',
      'out',
    ]);
    turn.free = false;
    await t.service.holdImages(t.app as never);
    turn.free = true;
    expect(t.registry.hold).toHaveBeenCalledTimes(1);
  });

  it('come with a pass that drops the configurations nobody can go back to', async () => {
    const t = setup();
    await t.service.holdEverywhere();
    expect(t.revisions.forgetConfigurations).toHaveBeenCalledWith(4, 24);
  });
});

describe('the reference an image is released by', () => {
  const OWN = `${HOST}/apps/a1:c1`;
  const own = (more: object = {}) =>
    setup({
      app: { imageRegistryHost: HOST, imageRef: `${HOST}/apps/a1:c0`, ...more },
    });

  it('is its content in the instance’s registry, whose tags are cleaned up', async () => {
    const t = own();
    expect(await t.service.releasable(t.app as never, OWN)).toBe(
      `${OWN}@${D1}`,
    );
  });

  it('is the content its build declared when the registry does not answer, and the tag when nobody says', async () => {
    const t = own();
    t.registry.digestOfTag.mockRejectedValue(new Error('down'));
    expect(await t.service.releasable(t.app as never, OWN, D2)).toBe(
      `${OWN}@${D2}`,
    );
    expect(await t.service.releasable(t.app as never, OWN)).toBe(OWN);
  });

  it('stays what runs when the running image is released again, though its tag moved', async () => {
    const t = own({ imageRef: OWN });
    t.revisions.findById.mockResolvedValue({
      imageRef: OWN,
      imageDigest: D2,
    } as never);
    expect(await t.service.releasable(t.app as never, OWN)).toBe(
      `${OWN}@${D2}`,
    );
  });

  it('is left alone anywhere else', async () => {
    const t = own();
    for (const ref of [REF, `${OWN}@${D2}`, `${HOST}/apps/other:c1`]) {
      expect(await t.service.releasable(t.app as never, ref)).toBe(ref);
    }
    expect(t.registry.digestOfTag).not.toHaveBeenCalled();
  });

  it('is, for a rollback, what the tag of the revision meant when it was held', async () => {
    const t = own();
    const to = (revision: object) =>
      t.service.imageOf(t.app as never, revision as never);
    expect(await to({ imageRef: OWN })).toBe(`${OWN}@${D2}`);
    expect(await to({ imageRef: OWN, imageDigest: D1 })).toBe(`${OWN}@${D1}`);
    expect(await to({ imageRef: REF })).toBe(REF);
  });
});
