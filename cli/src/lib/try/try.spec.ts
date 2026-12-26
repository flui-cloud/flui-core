import {
  demoImage,
  dockerState,
  existingDemo,
  startArgs,
  type Ran,
} from './local-demo';
import { CATALOGUE, mergeWays, readWays } from './ways';

const ran = (over: Partial<Ran>): Ran => ({
  ok: true,
  out: '',
  err: '',
  missing: false,
  ...over,
});

const container = (over: object) =>
  ran({
    out: JSON.stringify([
      {
        State: { Running: true },
        Config: {
          Image: 'demo:1',
          Env: ['FLUI_DEMO_PORT=4300'],
          Labels: { 'org.opencontainers.image.title': 'Flui demo' },
          ...over,
        },
      },
    ]),
  });

describe('ways to try Flui', () => {
  it('never takes a command, or a link that is not a web address, from the server', () => {
    const ways = mergeWays({
      ways: [
        {
          mode: 'docker',
          state: 'open',
          commands: [{ command: 'rm -rf /' }],
          links: [{ label: 'x', url: 'https://elsewhere.example' }],
        },
        {
          mode: 'showcase',
          state: 'open',
          links: [
            { label: 'Open', url: 'https://demo.example/try' },
            { label: 'Bad', url: 'javascript:alert(1)' },
          ],
        },
      ],
    });
    expect(JSON.stringify(ways)).not.toMatch(/rm -rf|elsewhere|javascript/);
    expect(ways.find((w) => w.mode === 'showcase')?.links).toHaveLength(1);
  });

  it('says what it could not check instead of calling it open', async () => {
    const failing = (() => Promise.reject(new Error('offline'))) as never;
    const ways = await readWays(failing);
    expect(ways).toHaveLength(3);
    expect(ways.every((w) => w.state === 'unknown')).toBe(true);
    expect(
      mergeWays({ ways: [{ mode: 'docker', state: 'great' }] })[1].state,
    ).toBe('unknown');
  });
});

describe('the demo on this computer', () => {
  it('starts what the catalogue publishes, on loopback only', () => {
    const args = startArgs(4300, demoImage({}));
    expect(args).toEqual([
      'run',
      '-d',
      '--name',
      'flui-demo',
      '-p',
      '127.0.0.1:4300:4300',
      '-e',
      'FLUI_DEMO_PORT=4300',
      `ghcr.io/flui-cloud/demo:${CATALOGUE.release}`,
    ]);
  });

  it('tells a missing Docker from one that is not running', async () => {
    expect(
      await dockerState(async () => ran({ ok: false, missing: true })),
    ).toBe('missing');
    expect(await dockerState(async () => ran({ ok: false }))).toBe('stopped');
    expect(await dockerState(async () => ran({}))).toBe('ready');
  });

  it('leaves alone a container of the same name that is not the demo', async () => {
    await expect(
      existingDemo(async () => container({ Labels: {} })),
    ).rejects.toThrow(/not the Flui demo/);
    expect(await existingDemo(async () => container({}))).toEqual({
      running: true,
      image: 'demo:1',
      port: 4300,
    });
    expect(await existingDemo(async () => ran({ ok: false }))).toBeNull();
  });
});
