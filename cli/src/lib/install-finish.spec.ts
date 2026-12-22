import { waitForInstallFinished } from './install-finish';

describe('waitForInstallFinished', () => {
  const clock = () => {
    let t = 0;
    return {
      now: () => t,
      sleep: async (ms: number) => {
        t += ms;
      },
    };
  };

  it('is done as soon as the stream showed the last line', async () => {
    const checkServer = jest.fn();
    await expect(
      waitForInstallFinished({
        sawLastLine: () => true,
        checkServer,
        timeoutMs: 1000,
      }),
    ).resolves.toBe(true);
    expect(checkServer).not.toHaveBeenCalled();
  });

  it('reads the file the installer leaves when the stream is gone', async () => {
    const answers = ['', '', 'done\n'];
    await expect(
      waitForInstallFinished({
        sawLastLine: () => false,
        checkServer: async () => answers.shift() ?? '',
        timeoutMs: 60_000,
        intervalMs: 10_000,
        ...clock(),
      }),
    ).resolves.toBe(true);
  });

  it('gives up when the time is up, and an unreachable server is not an answer', async () => {
    await expect(
      waitForInstallFinished({
        sawLastLine: () => false,
        checkServer: () => Promise.reject(new Error('timeout')),
        timeoutMs: 30_000,
        intervalMs: 10_000,
        ...clock(),
      }),
    ).resolves.toBe(false);
  });
});
