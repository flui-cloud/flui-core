export interface PowerSwitch {
  /** Asks the operating system to close, as its own power button would. */
  close: () => Promise<unknown>;
  isOff: () => Promise<boolean>;
  cut: () => Promise<unknown>;
}

const LOOK_EVERY_MS = 3_000;
export const CLOSES_WITHIN_MS = 120_000;

/**
 * Lets databases and files finish writing. Power is cut only on a server that
 * does not close in time, or that will not even take the request.
 */
export async function turnOff(
  server: PowerSwitch,
  wait: (ms: number) => Promise<void> = (ms) =>
    new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<'closed' | 'cut'> {
  try {
    await server.close();
  } catch {
    await server.cut();
    return 'cut';
  }
  for (let waited = 0; waited < CLOSES_WITHIN_MS; waited += LOOK_EVERY_MS) {
    await wait(LOOK_EVERY_MS);
    if (await server.isOff().catch(() => false)) return 'closed';
  }
  await server.cut();
  return 'cut';
}
