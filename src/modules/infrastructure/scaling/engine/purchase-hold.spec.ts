import {
  InstallStopped,
  NodeNotReady,
  readInstallCheck,
} from '../../clusters/utils/node-install.util';
import { OperationStatus } from '../../servers/entities/infrastructure-operations.entity';
import { JOINS_LOST_IN_A_ROW, purchaseHold, soldOut } from './purchase-hold';

const repo = (
  row: Record<string, unknown> | null,
  recent: Record<string, unknown>[] = [],
) => ({ findOne: async () => row, find: async () => recent }) as never;

const failed = (errorMessage: string) => ({
  status: OperationStatus.FAILED,
  createdAt: new Date('2026-09-25T10:00:00Z'),
  updatedAt: new Date('2026-09-25T10:00:00Z'),
  errorMessage,
});

describe('purchaseHold', () => {
  it('holds a real failure until a person asks to try again', async () => {
    const hold = await purchaseHold(
      repo(failed('Invalid SSH key location')),
      'c1',
      null,
      new Date('2026-09-25T12:00:00Z'),
    );
    expect(hold).toMatchObject({ error: 'Invalid SSH key location' });
    expect(hold?.until).toBeUndefined();
  });

  it('holds a sold-out order only for a short pause, then lets availability decide', async () => {
    const row = failed(
      'Operation failed: Hetzner API Error: unavailable (resource_unavailable)',
    );
    const during = await purchaseHold(
      repo(row),
      'c1',
      null,
      new Date('2026-09-25T10:05:00Z'),
    );
    expect(during?.until).toEqual(new Date('2026-09-25T10:10:00Z'));
    const after = await purchaseHold(
      repo(row),
      'c1',
      null,
      new Date('2026-09-25T10:11:00Z'),
    );
    expect(after).toBeNull();
  });

  it('takes the word of a module for it, whatever its provider calls it', async () => {
    const hold = await purchaseHold(
      repo({
        ...failed('OVHcloud has no room for this machine in GRA11 right now.'),
        metadata: { soldOut: true },
      }),
      'c1',
      null,
      new Date('2026-09-25T10:05:00Z'),
    );
    expect(hold).toMatchObject({
      cause: 'sold-out',
      until: new Date('2026-09-25T10:10:00Z'),
    });
  });

  describe('a machine that never joined', () => {
    const row = failed(
      'Node w-1 did not become Ready within 480s. Last status: unknown.',
    );
    const at = (time: string) => new Date(`2026-09-25T${time}Z`);

    it('holds for a pause, then another one may be tried', async () => {
      const during = await purchaseHold(
        repo(row, [row]),
        'c1',
        null,
        at('10:05:00'),
      );
      expect(during).toMatchObject({
        cause: 'did-not-join',
        until: at('10:10:00'),
      });
      expect(
        await purchaseHold(repo(row, [row]), 'c1', null, at('10:11:00')),
      ).toBeNull();
    });

    it('waits for a person once several in a row were lost', async () => {
      const lost = Array.from({ length: JOINS_LOST_IN_A_ROW }, () => row);
      const hold = await purchaseHold(
        repo(row, lost),
        'c1',
        null,
        at('12:00:00'),
      );
      expect(hold).not.toBeNull();
      expect(hold?.until).toBeUndefined();
    });
  });

  it.each([
    ['ran out of time', new NodeNotReady('w-1', 480_000, 'Last status: ?.')],
    [
      'gave up installing',
      new InstallStopped(
        'w-1',
        readInstallCheck(
          '[10:00:00] ERROR: K3s could not be downloaded\ninstall-given-up 3',
        ),
      ),
    ],
    [
      'could not be installed again',
      new InstallStopped('w-1', readInstallCheck('install-given-up 1')),
    ],
  ])('holds only for a pause when the machine %s', async (_how, error) => {
    const row = failed(error.message);
    const hold = (time: string) =>
      purchaseHold(
        repo(row, [row]),
        'c1',
        null,
        new Date(`2026-09-25T${time}Z`),
      );

    expect((await hold('10:05:00'))?.cause).toBe('did-not-join');
    expect(await hold('10:11:00')).toBeNull();
  });

  it('recognises the provider refusals that leave no server behind', () => {
    expect(
      soldOut('Hetzner API Error: error during placement (placement_error)'),
    ).toBe(true);
    expect(soldOut('SSH key with name x already exists on Hetzner')).toBe(
      false,
    );
    expect(soldOut(null)).toBe(false);
  });
});
