import { spawn } from 'node:child_process';
import { Args, Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import {
  DEMO_CONTAINER,
  DEMO_PORT,
  demoImage,
  demoUrl,
  dockerState,
  existingDemo,
  portFree,
  runDocker,
  startArgs,
  waitForDemo,
} from '../lib/try/local-demo';
import {
  CATALOGUE,
  readWays,
  SCENARIOS,
  TRY_MODES,
  type TryState,
  type TryWay,
} from '../lib/try/ways';

const STATE_WORDS: Record<TryState, string> = {
  open: 'open',
  'waiting-list': 'full, with a waiting list',
  paused: 'closed for now',
  soon: 'not open to the public yet',
  unreachable: 'not answering right now',
  unknown: 'could not be checked',
};

const DOCKER_HELP = {
  missing:
    'Docker is not installed on this computer. Install it from https://docs.docker.com/get-started/get-docker/ or explore in the browser instead: flui try showcase',
  stopped:
    'Docker is installed but not running. Start it and try again, or explore in the browser instead: flui try showcase',
};

export default class Try extends Command {
  static readonly description =
    'Try Flui without installing it: example data in the browser, a simulated demo in Docker on this computer, or a real space by invitation';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %>',
    '<%= config.bin %> <%= command.id %> docker',
    '<%= config.bin %> <%= command.id %> docker --scenario network-and-firewall --port 4300',
    '<%= config.bin %> <%= command.id %> docker --connect claude-code',
    '<%= config.bin %> <%= command.id %> docker --remove',
  ];

  static readonly args = {
    way: Args.string({
      description: 'Which way to try it; without it, all three are listed',
      options: TRY_MODES,
    }),
  };

  static readonly flags = {
    scenario: Flags.string({
      description: 'What to open first',
      options: SCENARIOS,
    }),
    port: Flags.integer({
      description: 'Port of the demo on this computer',
      default: DEMO_PORT,
      min: 1024,
      max: 65535,
    }),
    connect: Flags.string({
      description:
        'Print the command that connects an agent to the running demo',
      options: ['claude-code', 'codex', 'json'],
      exclusive: ['remove'],
    }),
    remove: Flags.boolean({
      description: 'Remove the demo from this computer',
      default: false,
    }),
    json: Flags.boolean({ description: 'Output as JSON', default: false }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(Try);
    const local = flags.connect || flags.remove || flags.port !== DEMO_PORT;
    if (local && args.way !== 'docker') {
      this.error('--port, --connect and --remove belong to: flui try docker');
    }
    if (args.way !== 'docker') return this.show(args.way, flags);

    const docker = await dockerState();
    if (docker !== 'ready') this.error(DOCKER_HELP[docker]);
    if (flags.remove) return this.remove();
    if (flags.connect) return this.connect(flags.connect);
    return this.start(flags.port, flags.scenario ?? SCENARIOS[0], flags.json);
  }

  private async show(
    way: string | undefined,
    flags: { scenario?: string; json: boolean },
  ): Promise<void> {
    const ways = (await readWays()).filter((w) => !way || w.mode === way);
    for (const w of ways) {
      if (w.mode !== 'showcase' || !flags.scenario) continue;
      for (const link of w.links) {
        const url = new URL(link.url);
        if (url.searchParams.has('scenario')) {
          url.searchParams.set('scenario', flags.scenario);
          link.url = url.toString();
        }
      }
    }
    if (flags.json) return this.log(JSON.stringify(ways, null, 2));
    this.log('');
    for (const w of ways) this.print(w);
  }

  private print(way: TryWay): void {
    const usable = way.state === 'open' || way.state === 'waiting-list';
    const state = STATE_WORDS[way.state];
    this.log(
      `  ${chalk.bold(way.title)}  ${chalk.dim(way.nature)}  ${usable ? chalk.green(state) : chalk.yellow(state)}`,
    );
    this.log(`    ${way.summary}`);
    if (way.mode === 'docker') this.log(`    ${chalk.cyan('flui try docker')}`);
    for (const link of way.links)
      this.log(`    ${link.label}: ${chalk.cyan(link.url)}`);
    this.log('');
  }

  private async start(
    port: number,
    scenario: string,
    json: boolean,
  ): Promise<void> {
    const image = demoImage();
    const known = await existingDemo();
    if (known && (known.image !== image || known.port !== port)) {
      this.error(
        `The demo is already on this computer, on port ${known.port}, from ${known.image}. Remove it first with: flui try docker --remove`,
      );
    }
    if (!known && !(await portFree(port))) {
      this.error(
        `Port ${port} is in use. Choose another one: flui try docker --port ${port + 1}`,
      );
    }
    if (known) {
      if (!known.running) await this.must(['start', DEMO_CONTAINER]);
    } else {
      await this.fetchImage(image);
      await this.must(startArgs(port, image));
    }
    if (!(await waitForDemo(port))) {
      this.error(
        `The demo did not answer within three minutes. Read why with: docker logs ${DEMO_CONTAINER}`,
      );
    }
    const url = demoUrl(port, scenario);
    if (json) {
      return this.log(
        JSON.stringify({ url, image, port, simulated: true }, null, 2),
      );
    }
    this.log(`\n  The demo is running. Everything in it is simulated.`);
    this.log(`  Open:              ${chalk.cyan(url)}`);
    this.log(`  Connect an agent:  flui try docker --connect claude-code`);
    this.log(`  Remove it:         flui try docker --remove\n`);
  }

  private async fetchImage(image: string): Promise<void> {
    if ((await runDocker(['image', 'inspect', image])).ok) return;
    this.logToStderr(`Downloading ${image}`);
    const code = await new Promise<number>((resolve) => {
      spawn('docker', ['pull', image], { stdio: ['ignore', 2, 2] })
        .once('error', () => resolve(1))
        .once('exit', (status) => resolve(status ?? 1));
    });
    if (code !== 0) {
      this.error(
        `${image} could not be downloaded. The same scenarios open in the browser: flui try showcase`,
      );
    }
  }

  private async connect(client: string): Promise<void> {
    const known = await existingDemo();
    if (!known?.running) {
      this.error('The demo is not running. Start it with: flui try docker');
    }
    this.log(
      await this.must(['exec', DEMO_CONTAINER, 'flui-demo', 'connect', client]),
    );
  }

  private async remove(): Promise<void> {
    if (!(await existingDemo())) {
      return this.log('The demo is not on this computer.');
    }
    await this.must(['rm', '-f', '-v', DEMO_CONTAINER]);
    this.log(
      `Removed. To free the disk as well: docker rmi ${CATALOGUE.docker.image}:${CATALOGUE.release}`,
    );
  }

  private async must(args: string[]): Promise<string> {
    const ran = await runDocker(args, 60_000);
    if (!ran.ok) this.error(ran.err || `docker ${args[0]} failed`);
    return ran.out;
  }
}
