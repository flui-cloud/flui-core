jest.mock('@kubernetes/client-node', () => ({}));

import { RestorePlacementService } from './restore-placement.service';

const asked = (
  metadata: Record<string, unknown>[],
  guest = false,
  userId: string | null = 'u1',
) =>
  new RestorePlacementService(
    {
      find: jest.fn().mockResolvedValue(metadata.map((m) => ({ metadata: m }))),
    } as never,
    { exists: jest.fn().mockResolvedValue(guest) } as never,
  ).mayUseMaster('c1', userId);

describe('where a restored database may run', () => {
  it.each<[string, Record<string, unknown>[], boolean]>([
    ['on the main server when there is no other', [], true],
    ['on a worker when there is one', [{}], false],
    [
      'on the main server when the others only keep the cluster up',
      [{ haRole: 'server' }, { haRole: 'server' }],
      true,
    ],
    [
      'on the main server when the only worker is there for a while',
      [{ temporary: true }],
      true,
    ],
    [
      'on the worker that stays, beside one there for a while',
      [{ temporary: true }, {}],
      false,
    ],
  ])('%s', async (_what, nodes, may) => {
    expect(await asked(nodes)).toBe(may);
  });

  it('never on the main server for someone who only borrows a space', async () => {
    expect(await asked([], true)).toBe(false);
  });

  it('does not take a request of no user for one of them', async () => {
    expect(await asked([], true, null)).toBe(true);
  });
});
