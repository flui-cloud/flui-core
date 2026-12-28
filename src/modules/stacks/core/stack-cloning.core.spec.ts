import { type StackCloning, copiedDataOf } from './stack-cloning.core';

const cloning = (clusterId?: string) =>
  ({
    from: { stackId: 's1', name: 'Shop', clusterId },
    data: {
      runs: [],
      real: { state: 'ready', at: '2026-12-27T10:00:00.000Z', databases: [] },
    },
  }) as unknown as StackCloning;

describe('what a finished copy says of its original', () => {
  it.each([
    ['on its own cluster', 'c1', true],
    ['on another cluster', 'c2', false],
    ['nobody knows where', undefined, true],
  ])('that it can reach one %s: %s', (_where, clusterId, reaches) => {
    expect(copiedDataOf(cloning(clusterId), 'c1')).toMatchObject({
      from: 'Shop',
      reachesOriginal: reaches,
    });
  });
});
