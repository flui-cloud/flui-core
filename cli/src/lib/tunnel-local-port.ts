import { createServer } from 'node:net';

export const TUNNEL_HOST = '127.0.0.1';
const DEFAULT_PORT_SPAN = 20;

/** Whether a listener can bind TUNNEL_HOST:port, which is what ssh -L will try. */
export function isTunnelPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once('error', () => resolve(false));
    probe.listen({ host: TUNNEL_HOST, port, exclusive: true }, () => {
      probe.close(() => resolve(true));
    });
  });
}

export function tunnelPortTakenMessage(port: number): string {
  return `${TUNNEL_HOST}:${port} is already in use by another program. Choose a free port with --local-port.`;
}

export async function assertTunnelPortFree(port: number): Promise<void> {
  if (!(await isTunnelPortFree(port))) {
    throw new Error(tunnelPortTakenMessage(port));
  }
}

/**
 * The local port the tunnel will really listen on. A port the person chose
 * is kept or refused, never swapped; the default moves to the next free one.
 */
export async function pickTunnelPort(opts: {
  requested?: number;
  fallback: number;
  span?: number;
}): Promise<number> {
  if (opts.requested !== undefined) {
    await assertTunnelPortFree(opts.requested);
    return opts.requested;
  }
  const span = opts.span ?? DEFAULT_PORT_SPAN;
  for (let port = opts.fallback; port < opts.fallback + span; port++) {
    if (await isTunnelPortFree(port)) return port;
  }
  throw new Error(
    `No free port on ${TUNNEL_HOST} from ${opts.fallback} to ${opts.fallback + span - 1}. Choose one with --local-port.`,
  );
}
