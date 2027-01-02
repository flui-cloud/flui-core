interface InstallState {
  status: string;
  errorMessage?: string;
}

const ENDED = ['RUNNING', 'FAILED', 'UNINSTALLING', 'UNINSTALLED'];

/** Reads an install until it ends or `limitMs` is over. A read that fails is tried again. */
export async function followInstall<T extends InstallState>(
  read: () => Promise<T>,
  { limitMs = 20 * 60_000, everyMs = 3_000 } = {},
): Promise<T> {
  const until = Date.now() + limitMs;
  for (;;) {
    const state = await read().catch((error: unknown) => {
      if (Date.now() >= until) throw error;
      return null;
    });
    if (state && (ENDED.includes(state.status) || Date.now() >= until)) {
      return state;
    }
    await new Promise((resolve) => setTimeout(resolve, everyMs));
  }
}
