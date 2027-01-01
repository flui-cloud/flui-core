import type { StoragePlace } from '../../../../src/modules/backups/utils/storage-access.util';
import { downloadKeptBackup } from './kept-backup';

const place = (bucket: string): StoragePlace => ({
  endpoint: `https://s3.${bucket}.test`,
  region: 'r',
  bucket,
  prefix: null,
  forcePathStyle: true,
  accessKey: `key-of-${bucket}`,
  secretKey: 'hidden',
});

const kept = (asked = {}) => ({
  identities: ['AGE-SECRET-KEY-1'],
  storage: { recipient: 'age1me', fingerprint: 'f', sealed: 's' },
  from: 'the vault of profile lost',
  asked,
  out: '/tmp/out',
  log: jest.fn(),
});

const opening =
  (...buckets: string[]) =>
  async () =>
    buckets.map(place);

describe('finding the backup of a lost installation again', () => {
  it('goes to the next storage when the first is gone with its provider', async () => {
    const run = jest.fn(async (args: string[]) =>
      args.includes('dead') ? 1 : 0,
    );
    const given = kept();
    expect(
      await downloadKeptBackup(given, run, opening('dead', 'safe')),
    ).toBeNull();
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[1]).toEqual([
      expect.arrayContaining(['--bucket', 'safe']),
      expect.objectContaining({ FLUI_STORAGE_ACCESS_KEY: 'key-of-safe' }),
    ]);
    expect(given.log.mock.calls.flat().join()).toContain('profile lost');
  });

  it('stops at the first that gives it back, with no key on the command line', async () => {
    const run = jest.fn(async () => 0);
    await downloadKeptBackup(kept(), run, opening('one', 'two'));
    expect(run).toHaveBeenCalledTimes(1);
    expect(JSON.stringify((run.mock.calls[0] as unknown[])[0])).not.toContain(
      'hidden',
    );
  });

  it('keeps to the bucket that was asked for', async () => {
    const run = jest.fn(async (_args: string[]) => 0);
    await downloadKeptBackup(
      kept({ bucket: 'two' }),
      run,
      opening('one', 'two'),
    );
    expect(run.mock.calls[0][0]).toContain('two');
    expect(
      await downloadKeptBackup(kept({ bucket: 'three' }), run, opening('one')),
    ).toContain('--bucket and --endpoint');
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('asks for the bucket when the kept copy does not open or gives nothing', async () => {
    const broken = async () => {
      throw new Error('no identity matched');
    };
    for (const [open, exit] of [
      [broken, 0],
      [opening(), 0],
      [opening('dead'), 1],
    ] as const) {
      expect(
        await downloadKeptBackup(kept(), async () => exit, open),
      ).toContain('--bucket and --endpoint');
    }
  });
});
