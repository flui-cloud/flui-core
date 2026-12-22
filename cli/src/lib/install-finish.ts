/** What the installer leaves on the server once it has run to the end. */
export const INSTALL_DONE_FILE = '/var/log/flui-bootstrap-complete';

export const INSTALL_DONE_CHECK = `test -f ${INSTALL_DONE_FILE} && echo done || true`;

/**
 * Waits for the installer to finish: its last line seen in the stream, or the
 * file it leaves behind read over SSH. False when the time is up first.
 */
export async function waitForInstallFinished(opts: {
  sawLastLine: () => boolean;
  checkServer: () => Promise<string>;
  timeoutMs: number;
  intervalMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<boolean> {
  const now = opts.now ?? Date.now;
  const sleep =
    opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const interval = opts.intervalMs ?? 15_000;
  const deadline = now() + opts.timeoutMs;
  for (;;) {
    if (opts.sawLastLine()) return true;
    const answer = await opts.checkServer().catch(() => '');
    if (answer.trim() === 'done') return true;
    if (now() >= deadline) return false;
    await sleep(interval);
  }
}
