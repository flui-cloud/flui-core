import { ChildProcess, execFile, spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { promisify } from 'node:util';
import {
  SPEED_BYTES,
  SPEED_NAMESPACE,
  SPEED_PORT,
  SPEED_SECONDS,
  megabits,
  parseStep,
  receiveJob,
  sendJob,
} from './speed-programs.core';

const UNTIL = Date.now() + 60_000;
const send = () =>
  sendJob({ name: 'send', node: null, token: 'secret', until: UNTIL });
const receive = () =>
  receiveJob({
    name: 'receive',
    node: 'worker-1',
    token: 'secret',
    until: UNTIL,
    host: 'speed.invalid',
    address: '127.0.0.1',
    port: SPEED_PORT,
    secure: false,
  });
const program = (job: ReturnType<typeof send>) => {
  const { command, env } = job.spec!.template.spec!.containers[0];
  return {
    command: command!,
    env: Object.fromEntries(env!.map((e) => [e.name, e.value!])),
  };
};
const freePort = () =>
  new Promise<number>((resolve) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });

describe('the programs of the speed test', () => {
  it('stop at 100 MB or eight seconds, and the cluster removes them', () => {
    expect(program(send()).env).toMatchObject({
      BYTES: String(SPEED_BYTES),
      SECONDS: String(SPEED_SECONDS),
    });
    for (const { metadata, spec } of [send(), receive()]) {
      expect(metadata!.namespace).toBe(SPEED_NAMESPACE);
      expect(spec!.backoffLimit).toBe(0);
      expect(spec!.activeDeadlineSeconds).toBeLessThanOrEqual(60);
      expect(spec!.ttlSecondsAfterFinished).toBe(60);
    }
  });

  it('hold no key of the cluster and no part of the server', () => {
    for (const { spec } of [send(), receive()]) {
      const pod = spec!.template.spec!;
      expect(pod.automountServiceAccountToken).toBe(false);
      expect(pod.hostNetwork).toBeUndefined();
      expect(pod.volumes).toBeUndefined();
      expect(pod.containers[0].securityContext!.capabilities).toEqual({
        drop: ['ALL'],
      });
    }
  });

  describe('run for real', () => {
    let sender: ChildProcess;
    let port: number;
    let ended: Promise<number | null>;

    beforeEach(async () => {
      port = await freePort();
      const { command, env } = program(send());
      const script = command[2].replace(`("", ${SPEED_PORT})`, `("", ${port})`);
      sender = spawn(command[0], ['-c', script], {
        env: { ...process.env, ...env, BYTES: '3000000' },
      });
      ended = new Promise((resolve) => sender.once('exit', resolve));
    });
    afterEach(() => sender.kill());

    const download = async (token = 'secret', patience = 10_000) => {
      const { command, env } = program(receive());
      const { stdout } = await promisify(execFile)(
        command[0],
        command.slice(1),
        {
          env: {
            ...process.env,
            ...env,
            TOKEN: token,
            PORT: String(port),
            FOR: String(patience / 1000),
          },
        },
      );
      return stdout.trim().split('\n').map(parseStep);
    };

    it('move what they were told to, once, and end', async () => {
      const last = (await download()).at(-1)!;
      expect(last).toMatchObject({ bytes: 3_000_000, done: true });
      expect(megabits(last)).toBeGreaterThan(0);
      expect(await ended).toBe(0);
    });

    it('say nothing of a download that was cut off', async () => {
      const server = createServer((socket) => {
        socket.once('data', () => {
          socket.write('HTTP/1.1 200 OK\r\n\r\n' + 'x'.repeat(1000));
          setTimeout(() => socket.resetAndDestroy(), 100);
        });
      });
      const cut = await freePort();
      await new Promise<void>((ready) =>
        server.listen(cut, '127.0.0.1', ready),
      );
      sender.kill();
      port = cut;
      await expect(download()).rejects.toThrow();
      server.close();
    });

    it('send nothing to who does not know the path', async () => {
      await expect(download('guess', 1_500)).rejects.toThrow();
      expect((await download()).at(-1)!.bytes).toBe(3_000_000);
    });
  });
});

describe('megabits', () => {
  it('is the speed in the unit providers use', () => {
    expect(megabits({ bytes: 100_000_000, seconds: 0.8 })).toBe(1000);
    expect(megabits({ bytes: 0, seconds: 1 })).toBeNull();
  });
});
