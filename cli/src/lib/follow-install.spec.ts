import { followInstall } from './follow-install';

const reads = (...states: Array<string | Error>) => {
  const left = [...states];
  return jest.fn(async () => {
    const next = left.length > 1 ? left.shift()! : left[0];
    if (next instanceof Error) throw next;
    return { status: next };
  });
};

describe('followInstall', () => {
  it('reads until the install ends, over a read that fails', async () => {
    const read = reads(
      'PENDING',
      new Error('offline'),
      'INSTALLING',
      'RUNNING',
    );
    await expect(followInstall(read, { everyMs: 1 })).resolves.toEqual({
      status: 'RUNNING',
    });
    expect(read).toHaveBeenCalledTimes(4);
  });

  it('gives back where it is when the time is over', async () => {
    await expect(
      followInstall(reads('INSTALLING'), { everyMs: 1, limitMs: 5 }),
    ).resolves.toEqual({ status: 'INSTALLING' });
  });
});
