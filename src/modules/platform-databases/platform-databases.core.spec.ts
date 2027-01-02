import {
  earlierCopiesIn,
  moveIn,
  placeOf,
  underWay,
  viewOf,
} from './platform-databases.core';

const volume = (
  name: string,
  claim: string,
  path: string,
  phase = 'Bound',
  policy = 'Delete',
) =>
  ({
    metadata: { name },
    spec: {
      claimRef: { namespace: 'flui-system', name: claim },
      local: { path },
      persistentVolumeReclaimPolicy: policy,
    },
    status: { phase },
  }) as never;

const SHARED = '/var/lib/flui/storage';
const LOCAL = '/var/lib/flui/local';
const onShared = [
  volume('pvc-a', 'postgres-data', `${SHARED}/a`),
  volume('pvc-b', 'redis-data', `${SHARED}/b`),
];
const onServer = [
  volume('pvc-c', 'postgres-data', `${LOCAL}/c`),
  volume('pvc-d', 'redis-data', `${LOCAL}/d`),
];
const left = volume(
  'pvc-a',
  'postgres-data',
  `${SHARED}/a`,
  'Released',
  'Retain',
);
const now = Date.parse('2027-01-02T03:00:00Z');
const found = (extra: object = {}) => ({
  volumes: onShared,
  record: undefined,
  busy: 0,
  lastBackupAt: null,
  now,
  ...extra,
});

describe('where the databases of Flui are', () => {
  it('tells the shared volume from the disk of the server', () => {
    expect(placeOf(onShared)).toBe('shared');
    expect(placeOf(onServer)).toBe('server');
  });

  it('counts a move done by half as still on the shared volume', () => {
    expect(placeOf([onServer[0], onShared[1]])).toBe('shared');
  });

  it('does not guess when one of them has no volume', () => {
    expect(placeOf([onServer[0]])).toBe('unknown');
    expect(viewOf(found({ volumes: [] })).canMove).toBe(false);
  });

  it('takes the disk under another cluster default as the disk of the server', () => {
    expect(
      placeOf([
        volume('pvc-e', 'postgres-data', '/var/lib/rancher/k3s/storage/e'),
        volume('pvc-f', 'redis-data', '/var/lib/rancher/k3s/storage/f'),
      ]),
    ).toBe('server');
  });
});

describe('whether they can move', () => {
  it('lets them move when nothing else is going on', () => {
    expect(viewOf(found())).toMatchObject({ canMove: true, whyNot: null });
  });

  it('waits for the operations under way, whose state is in those databases', () => {
    expect(viewOf(found({ busy: 2 }))).toMatchObject({
      canMove: false,
      whyNot: '2 operations are under way: wait until they end.',
    });
  });

  it('does not start a second move, and does not wait for a dead one for ever', () => {
    const record = { state: 'moving', changedAt: '2027-01-02T02:58:00Z' };
    expect(viewOf(found({ record })).whyNot).toBe('They are moving now.');
    expect(
      underWay(moveIn({ ...record, changedAt: '2027-01-01T02:58:00Z' }), now),
    ).toBe(false);
  });

  it('lets a person try again after one that went back, and not after one that got stuck', () => {
    expect(viewOf(found({ record: { state: 'back' } })).canMove).toBe(true);
    expect(
      viewOf(found({ record: { state: 'stuck', says: 'look' } })),
    ).toMatchObject({ canMove: false, whyNot: 'Look.' });
  });
});

describe('what a move leaves behind', () => {
  it('names only released volumes of these databases on the shared volume', () => {
    expect(
      earlierCopiesIn([
        ...onServer,
        left,
        volume('pvc-x', 'other', `${SHARED}/x`, 'Released', 'Retain'),
        volume('pvc-y', 'redis-data', `${LOCAL}/y`, 'Released', 'Retain'),
      ]),
    ).toEqual(['pvc-a']);
  });

  it('never offers them while the databases are still there', () => {
    expect(viewOf(found({ volumes: [...onShared, left] })).earlierCopies).toBe(
      false,
    );
    expect(viewOf(found({ volumes: [...onServer, left] })).earlierCopies).toBe(
      true,
    );
  });
});
