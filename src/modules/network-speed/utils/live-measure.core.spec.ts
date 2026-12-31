import { execFile } from 'node:child_process';
import { createServer } from 'node:net';
import { promisify } from 'node:util';
import {
  LIVE_MS,
  Place,
  SAMPLE_EVERY_MS,
  TURN_MS,
  linksOf,
  parseSample,
  probeJob,
  probeJobName,
  turnAt,
  turnSpan,
} from './live-measure.core';

const place = (id: string): Place => ({
  id,
  name: id,
  provider: 'hetzner',
  region: 'nbg1',
  running: true,
  address: '192.0.2.1',
  port: 443,
  node: null,
});

const START = new Date('2026-12-30T20:00:00.000Z');
const after = (ms: number) => START.getTime() + ms;

const job = (forMs: number) =>
  probeJob({
    name: 'p',
    node: null,
    span: { rounds: 30, until: Date.now() + forMs },
    targets: [{ link: 'a_b', address: '192.0.2.1', port: 443 }],
  });

const env = (name: string) =>
  job(TURN_MS).spec!.template.spec!.containers[0].env!.find(
    (e) => e.name === name,
  )!.value!;

describe('the time a click gives', () => {
  it('is ten turns of a minute, then nothing', () => {
    expect(turnAt(START, after(0))).toBe(0);
    expect(turnAt(START, after(TURN_MS))).toBe(1);
    expect(turnAt(START, after(LIVE_MS - 1))).toBe(9);
    expect(turnAt(START, after(LIVE_MS))).toBeNull();
    expect(turnAt(START, after(LIVE_MS * 100))).toBeNull();
    expect(turnAt(START, after(-1))).toBeNull();
  });
});

describe('the measuring program', () => {
  it('has one name per place and turn, whichever copy of the API asks', () => {
    const name = probeJobName('clusters', START, 3, 'a');
    expect(probeJobName('clusters', new Date(START), 3, 'a')).toBe(name);
    expect(probeJobName('clusters', START, 4, 'a')).not.toBe(name);
    expect(probeJobName('clusters', START, 3, 'b')).not.toBe(name);
    expect(name).toMatch(/^[a-z0-9-]{1,63}$/);
  });

  it('never makes more rounds than fit in what is left of its turn', () => {
    const rounds = (gone: number) => turnSpan(START, 0, after(gone)).rounds;
    expect(rounds(0)).toBe(TURN_MS / SAMPLE_EVERY_MS);
    expect(rounds(TURN_MS - 9_000)).toBe(4);
    expect(rounds(TURN_MS - 10)).toBe(1);
    expect(turnSpan(START, 2, after(0)).until).toBe(after(3 * TURN_MS));
    expect(Number(env('ROUNDS'))).toBe(30);
  });

  it('is ended and removed by the cluster, not by Flui', () => {
    const { spec } = job(TURN_MS);
    expect(spec!.activeDeadlineSeconds).toBe(65);
    expect(spec!.template.spec!.activeDeadlineSeconds).toBe(65);
    expect(spec!.template.spec!.terminationGracePeriodSeconds).toBe(1);
    expect(spec!.ttlSecondsAfterFinished).toBe(120);
    expect(spec!.backoffLimit).toBe(0);
  });

  it('holds no key of the cluster and no part of the server', () => {
    const pod = job(TURN_MS).spec!.template.spec!;
    expect(pod.automountServiceAccountToken).toBe(false);
    expect(pod.hostNetwork).toBeUndefined();
    expect(pod.volumes).toBeUndefined();
    expect(pod.containers[0].securityContext!.capabilities).toEqual({
      drop: ['ALL'],
    });
  });

  it('measures what answers, says what does not, and stops by itself', async () => {
    const server = createServer((socket) => socket.end());
    await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
    const { port } = server.address() as { port: number };
    const [python, ...args] =
      job(TURN_MS).spec!.template.spec!.containers[0].command!;
    const { stdout } = await promisify(execFile)(python, args, {
      env: {
        ...process.env,
        ROUNDS: '2',
        EVERY: '0.05',
        TIMEOUT: '0.5',
        FOR: '60',
        TARGETS: JSON.stringify([
          { link: 'up', address: '127.0.0.1', port },
          { link: 'down', address: '127.0.0.1', port: 1 },
        ]),
      },
    });
    server.close();
    const read = stdout.trim().split('\n').map(parseSample);
    expect(read.map((sample) => sample?.link)).toEqual([
      'up',
      'down',
      'up',
      'down',
    ]);
    expect(read[0]!.ms).toBeGreaterThan(0);
    expect(read[1]!.ms).toBeNull();
  });

  it('stops at the end of its turn however many rounds are left', async () => {
    const [python, ...args] =
      job(TURN_MS).spec!.template.spec!.containers[0].command!;
    const began = Date.now();
    await promisify(execFile)(python, args, {
      env: {
        ...process.env,
        ROUNDS: '1000',
        EVERY: '0.05',
        TIMEOUT: '0.2',
        FOR: '0.6',
        TARGETS: JSON.stringify([
          { link: 'down', address: '127.0.0.1', port: 1 },
        ]),
      },
    });
    expect(Date.now() - began).toBeLessThan(5_000);
  });
});

describe('what is measured', () => {
  it('is every pair once', () => {
    expect(linksOf(['a', 'b', 'c'].map(place)).map((l) => l.id)).toEqual([
      'a_b',
      'a_c',
      'b_c',
    ]);
  });

  it('skips lines that are not a measure', () => {
    expect(parseSample('Traceback')).toBeNull();
    expect(parseSample('{"link":3,"ms":1}')).toBeNull();
    expect(parseSample('{"link":"a_b","ms":"1"}')).toBeNull();
    expect(parseSample('{"link":"a_b","ms":null}')).toEqual({
      link: 'a_b',
      ms: null,
    });
  });
});
