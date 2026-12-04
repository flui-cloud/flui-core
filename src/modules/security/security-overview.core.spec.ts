import {
  NO_SIGN_INS,
  NodeHygiene,
  NodeSignIns,
  RUNTIME_NOT_SET_UP,
  buildAccess,
  buildNodes,
  k3sBehind,
  overallState,
  rebootOverdue,
  sightFrom,
} from './security-overview.core';
import { overviewText } from './security-overview.text';

const NOW = new Date('2026-12-03T20:00:00.000Z');
const K3S = 'v1.35.10+k3s1';

const node = (
  over: Partial<Omit<NodeHygiene, 'rebootOverdue'>> = {},
): Omit<NodeHygiene, 'rebootOverdue'> => ({
  cluster: 'control',
  node: 'master-1',
  securityUpdates: true,
  rebootRequired: false,
  rebootPendingSince: null,
  rebootAt: null,
  k3s: K3S,
  k3sBehind: false,
  ...over,
});

const pending = (since: string, window: string | null) =>
  node({
    node: 'worker-1',
    rebootRequired: true,
    rebootPendingSince: since,
    rebootAt: window,
  });

describe('k3sBehind', () => {
  it('compares K3s versions by number, and never calls unknown behind', () => {
    expect(k3sBehind('v1.35.4+k3s1', K3S)).toBe(true);
    expect(k3sBehind(K3S, K3S)).toBe(false);
    expect(k3sBehind('v1.35.10+k3s2', K3S)).toBe(false);
    expect(k3sBehind(null, K3S)).toBe(false);
  });
});

describe('rebootOverdue', () => {
  it('leaves a reboot to its window for a week, and no longer', () => {
    const window = '2026-12-09T22:00:00.000Z';
    expect(
      rebootOverdue(pending('2026-12-01T00:00:00.000Z', window), NOW),
    ).toBe(false);
    expect(
      rebootOverdue(pending('2026-11-20T00:00:00.000Z', window), NOW),
    ).toBe(true);
    expect(rebootOverdue(pending('2026-12-01T00:00:00.000Z', null), NOW)).toBe(
      true,
    );
    expect(
      rebootOverdue(node({ rebootRequired: true, rebootAt: window }), NOW),
    ).toBe(false);
  });
});

describe('buildNodes', () => {
  it('is ok when every node installs updates and runs the release K3s', () => {
    expect(buildNodes([node()], K3S, null, [], NOW).state).toBe('ok');
  });

  it('is ok with a reboot a window will take, and says when', () => {
    const block = buildNodes(
      [node(), pending('2026-12-02T08:00:00.000Z', '2026-12-09T22:00:00.000Z')],
      K3S,
      null,
      [],
      NOW,
    );
    expect(block.state).toBe('ok');
    expect(block.reason).toBe(
      '1 node reboots in the maintenance window of 2026-12-09 22:00 UTC',
    );
    expect(block.items[1].rebootOverdue).toBe(false);
  });

  it('asks for attention when no window will take a reboot', () => {
    const block = buildNodes(
      [pending('2026-12-02T08:00:00.000Z', null)],
      K3S,
      null,
      [],
      NOW,
    );
    expect(block.state).toBe('attention');
    expect(block.reason).toBe(
      '1 node waits for a reboot and no maintenance window is set',
    );
  });

  it('asks for attention when a reboot has waited more than a week', () => {
    const block = buildNodes(
      [pending('2026-11-20T08:00:00.000Z', '2026-12-09T22:00:00.000Z')],
      K3S,
      null,
      [],
      NOW,
    );
    expect(block.reason).toBe(
      '1 node has waited more than 7 days for a reboot',
    );
  });

  it('names updates off before anything else, and K3s behind as attention', () => {
    expect(
      buildNodes([node({ securityUpdates: false })], K3S, null, [], NOW).reason,
    ).toBe('1 node does not install security updates');
    expect(
      buildNodes([node({ k3sBehind: true })], K3S, null, [], NOW).state,
    ).toBe('attention');
  });

  it('treats a node that has not reported as something to look at', () => {
    const block = buildNodes(
      [node({ securityUpdates: null })],
      K3S,
      null,
      [],
      NOW,
    );
    expect(block.state).toBe('attention');
    expect(block.reason).toMatch(/not reported/);
  });
});

describe('buildAccess', () => {
  const grant = {
    id: 'c1',
    action: 'PUT /x',
    sentence: 'deploy',
    since: '2026-12-01T00:00:00.000Z',
    lastUsedAt: null,
  };

  it('asks for attention while a request waits or something is granted permanently', () => {
    expect(buildAccess([], false, 0, 2).state).toBe('ok');
    expect(buildAccess([], false, 0, 0).reason).toBe(
      'Nothing granted permanently and no request waiting',
    );
    expect(buildAccess([], false, 1, 0).reason).toBe(
      '1 access request waits for an answer',
    );
    expect(buildAccess([grant], true, 0, 0)).toMatchObject({
      state: 'attention',
      canRevoke: true,
      canMarkKnown: true,
      sshAlerts: 'ok',
    });
  });

  const withoutCertificate = (open: boolean) => ({
    cluster: 'control',
    node: 'master-1',
    user: 'root',
    address: '203.0.113.7',
    at: '2026-12-04T16:13:30.000Z',
    open,
  });
  const newAddress = {
    id: 'a1',
    cluster: 'control',
    node: 'master-1',
    user: 'root',
    address: '198.51.100.4',
    firstSeenAt: '2026-12-04T16:00:00.000Z',
    lastSeenAt: '2026-12-04T16:10:00.000Z',
  };
  const signIns = (over: Partial<NodeSignIns>): NodeSignIns => ({
    ...NO_SIGN_INS,
    ...over,
  });

  it('puts a sign-in without a certificate first: act while its alert fires, attention for a week after', () => {
    expect(
      buildAccess(
        [grant],
        true,
        1,
        0,
        signIns({ withoutCertificate: [withoutCertificate(true)] }),
      ),
    ).toMatchObject({
      state: 'act',
      sshAlerts: 'act',
      reason: '1 sign-in to the nodes without a Flui certificate',
    });
    expect(
      buildAccess(
        [],
        true,
        0,
        0,
        signIns({ withoutCertificate: [withoutCertificate(false)] }),
      ),
    ).toMatchObject({
      state: 'attention',
      reason:
        '1 sign-in to the nodes without a Flui certificate in the last 7 days',
    });
  });

  it('asks for attention for an address nobody marked as known, and for failures piling up', () => {
    expect(
      buildAccess(
        [],
        true,
        0,
        0,
        signIns({ newAddresses: [newAddress, { ...newAddress, id: 'a2' }] }),
      ),
    ).toMatchObject({
      state: 'attention',
      reason: '2 addresses nobody marked as known signed in to the nodes',
    });
    expect(
      buildAccess(
        [],
        false,
        0,
        0,
        signIns({
          failedAttempts: [
            {
              cluster: 'control',
              node: 'master-1',
              since: '2026-12-04T16:00:00.000Z',
            },
          ],
        }),
      ),
    ).toMatchObject({
      state: 'attention',
      sshAlerts: 'attention',
      canMarkKnown: false,
      reason: 'Failed sign-ins keep coming on 1 node',
    });
  });

  it('lists the sign-ins worth a look in the text, with the id an address is marked known by', () => {
    const text = overviewText({
      state: 'act',
      checkedAt: '2026-12-04T17:00:00.000Z',
      release: '0.16.0-rc.11',
      access: buildAccess(
        [],
        true,
        0,
        0,
        signIns({
          withoutCertificate: [withoutCertificate(true)],
          newAddresses: [newAddress],
        }),
      ),
    });
    expect(text).toContain(
      '2026-12-04 16:13 UTC · root on control/master-1 from 203.0.113.7 · alert open',
    );
    expect(text).toContain(
      '198.51.100.4 · root on control/master-1 · first 2026-12-04 16:00 UTC, last 2026-12-04 16:10 UTC · a1',
    );
  });
});

describe('sightFrom', () => {
  it('gives each block to the section it belongs to', () => {
    expect(
      sightFrom([{ key: 'infrastructure', level: 'read-only' }], false),
    ).toEqual({
      infrastructure: true,
      access: false,
      canRevoke: false,
    });
    expect(sightFrom([{ key: 'access', level: 'full' }], false)).toEqual({
      infrastructure: false,
      access: true,
      canRevoke: true,
    });
  });

  it('lets only a person with full access revoke', () => {
    expect(
      sightFrom([{ key: 'access', level: 'read-only' }], false).canRevoke,
    ).toBe(false);
    expect(sightFrom([{ key: 'access', level: 'full' }], true).canRevoke).toBe(
      false,
    );
  });
});

describe('overviewText', () => {
  it('shows each block, the images to act on and the nodes to look at', () => {
    const text = overviewText({
      state: 'act',
      checkedAt: '2026-12-03T20:00:00.000Z',
      release: '0.16.0-rc.5',
      clusters: 1,
      nodes: 2,
      exposure: {
        state: 'act',
        reason: 'Flui 0.16.0 fixes 1 of the images that run',
        findingsAt: null,
        exploited: 1,
        exploitedImages: 1,
        criticalWithFix: 2,
        update: { version: '0.16.0', fixes: 1 },
        notAssessed: 0,
        unreachableClusters: [],
        items: [
          {
            component: 'grafana',
            group: 'platform',
            image: 'grafana/grafana:13.0.1',
            running: '13.0.1',
            clusters: ['control'],
            exploited: 1,
            critical: 2,
            criticalWithFix: 2,
            fix: 'platform-update',
            fixVersion: '0.16.0',
            open: true,
          },
          {
            component: 'drbd',
            group: 'platform',
            image: 'quay.io/piraeusdatastore/drbd9-trixie:v9.3.4',
            running: 'v9.3.4',
            clusters: ['control'],
            exploited: 0,
            critical: 29,
            criticalWithFix: 0,
            fix: 'none',
            fixVersion: null,
            open: false,
          },
        ],
      },
      access: buildAccess(
        [
          {
            id: 'c1',
            action: 'PUT /x',
            sentence: 'deploy an image to shop-api',
            since: '2026-11-12T10:00:00.000Z',
            lastUsedAt: null,
          },
        ],
        true,
        0,
        0,
      ),
      runtime: RUNTIME_NOT_SET_UP,
      nodeHygiene: buildNodes(
        [
          node(),
          pending('2026-12-02T08:00:00.000Z', '2026-12-09T22:00:00.000Z'),
        ],
        K3S,
        null,
        [],
        NOW,
      ),
    });
    expect(text).toContain('Security: Action needed · Flui 0.16.0-rc.5');
    expect(text).toContain(
      'Runtime    Not set up     Runtime detection is not set up',
    );
    expect(text).toContain(
      'grafana (platform) grafana/grafana:13.0.1 · control · 1 exploited, 2 critical · fixed by Flui 0.16.0',
    );
    expect(text).toContain(
      '1 more image with critical findings waits upstream',
    );
    expect(text).toContain('Granted permanently (1)');
    expect(text).toContain(
      'control/worker-1 · reboots in the window of 2026-12-09 22:00 UTC',
    );
    expect(text).not.toContain('control/master-1');
  });

  it('leaves out what the caller may not see', () => {
    const text = overviewText({
      state: 'ok',
      checkedAt: '2026-12-03T20:00:00.000Z',
      release: '0.16.0-rc.5',
      access: buildAccess([], false, 0, 0),
    });
    expect(text).toContain('Access');
    expect(text).not.toContain('Exposure');
    expect(text).not.toContain('Nodes');
    expect(text).not.toContain('cluster');
  });
});

describe('overallState', () => {
  it('takes the worst block and ignores what is not set up', () => {
    expect(overallState(['ok', 'not-set-up'])).toBe('ok');
    expect(overallState(['ok', 'attention'])).toBe('attention');
    expect(overallState(['attention', 'act', 'ok'])).toBe('act');
    expect(overallState([])).toBe('ok');
  });
});
