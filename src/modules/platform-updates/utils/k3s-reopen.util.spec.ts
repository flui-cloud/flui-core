import { nodesToReopen } from './k3s-reopen.util';

const node = (name: string, schedulable?: boolean) => ({
  name,
  server: false,
  kubeletVersion: 'v1.35.11+k3s1',
  ready: true,
  schedulable,
});

describe('nodesToReopen', () => {
  it('names the nodes found open that are cordoned now, and nothing else', () => {
    expect(
      nodesToReopen(
        ['master-0', 'worker-1'],
        [
          node('master-0', false),
          node('worker-1', true),
          node('worker-2', false),
        ],
      ),
    ).toEqual(['master-0']);
  });

  it('reopens nothing without a record of what was open, or when a node was not read', () => {
    expect(nodesToReopen(undefined, [node('master-0', false)])).toEqual([]);
    expect(nodesToReopen(['master-0'], [node('master-0')])).toEqual([]);
  });
});
