import { execFile } from 'node:child_process';
import { createServer } from 'node:net';
import { CATALOGUE } from './ways';

const docker = CATALOGUE.docker;

export const DEMO_CONTAINER = docker.container;
export const DEMO_PORT = docker.port;

export interface Ran {
  ok: boolean;
  out: string;
  err: string;
  missing: boolean;
}

export type Run = (args: string[], timeoutMs?: number) => Promise<Ran>;

export const runDocker: Run = (args, timeoutMs = 20_000) =>
  new Promise((resolve) => {
    execFile(
      'docker',
      args,
      { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) =>
        resolve({
          ok: !error,
          out: stdout.trim(),
          err: stderr.trim(),
          missing: (error as NodeJS.ErrnoException | null)?.code === 'ENOENT',
        }),
    );
  });

export const demoImage = (env: NodeJS.ProcessEnv = process.env): string =>
  env.FLUI_DEMO_IMAGE?.trim() || `${docker.image}:${CATALOGUE.release}`;

/** The arguments of the catalogue's own command, so the CLI starts what the site and the agents show. */
export function startArgs(port: number, image: string): string[] {
  return docker.run
    .replace(`{image}:{release}`, image)
    .replaceAll('{container}', DEMO_CONTAINER)
    .replaceAll('{port}', String(port))
    .split(' ')
    .slice(1);
}

export const demoUrl = (port: number, scenario?: string): string => {
  const base = docker.open.replaceAll('{port}', String(port));
  return scenario ? `${base}/try?scenario=${scenario}` : base;
};

export type DockerState = 'ready' | 'missing' | 'stopped';

export async function dockerState(run: Run = runDocker): Promise<DockerState> {
  const asked = await run(['ps', '--quiet']);
  if (asked.missing) return 'missing';
  return asked.ok ? 'ready' : 'stopped';
}

export interface DemoContainer {
  running: boolean;
  image: string;
  port: number;
}

/** The demo already on this computer, or null. A container of the same name that is not the demo is an error. */
export async function existingDemo(
  run: Run = runDocker,
): Promise<DemoContainer | null> {
  const asked = await run(['container', 'inspect', DEMO_CONTAINER]);
  if (!asked.ok) return null;
  const [found] = JSON.parse(asked.out) as {
    State: { Running: boolean };
    Config: { Image: string; Env: string[]; Labels?: Record<string, string> };
  }[];
  if (found.Config.Labels?.['org.opencontainers.image.title'] !== 'Flui demo') {
    throw new Error(
      `A container named ${DEMO_CONTAINER} exists and is not the Flui demo. Rename or remove it, then try again.`,
    );
  }
  const port = found.Config.Env.find((e) => e.startsWith('FLUI_DEMO_PORT='));
  return {
    running: found.State.Running,
    image: found.Config.Image,
    port: Number(port?.split('=')[1]) || DEMO_PORT,
  };
}

export const portFree = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const probe = createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
  });

export async function waitForDemo(
  port: number,
  timeoutMs = 180_000,
  fetcher: typeof fetch = fetch,
): Promise<boolean> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    try {
      const answer = await fetcher(`${demoUrl(port)}/healthz`, {
        signal: AbortSignal.timeout(2000),
      });
      const body = (await answer.json()) as { simulated?: boolean };
      if (answer.ok && body.simulated) return true;
    } catch {
      /* not listening yet */
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}
