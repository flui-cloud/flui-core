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

  it('and keeps what the copy said, once for each database, without what is history or said nothing', () => {
    const run = (id: string, more: object) => ({
      id,
      component: 'db',
      state: 'done',
      closed: true,
      ...more,
    });
    const made = cloning('c1');
    made.data.runs = [
      run('first', { kind: 'copy', log: 'Half of it.' }),
      run('broken', { kind: 'copy', log: 'Nothing.', state: 'failed' }),
      run('copy', { kind: 'copy', log: 'Set a password for "app".' }),
      run('before', { kind: 'copy', component: 'cache', log: 'Old.' }),
      run('quiet', { kind: 'copy', component: 'cache' }),
      run('step', { kind: 'step', log: 'UPDATE 3' }),
      run('refused', { kind: 'definitions', component: 'queue' }),
      run('broker', { kind: 'definitions', component: 'queue', closed: false }),
    ] as unknown as StackCloning['data']['runs'];
    expect(copiedDataOf(made, 'c1').setUp.map((r) => r.id)).toEqual([
      'copy',
      'broker',
    ]);
  });
});
