import { randomBytes } from 'node:crypto';
import {
  NameServersChoice,
  PROVIDER_NAME_SERVERS,
  describeNameServers,
  readyChoiceOf,
} from 'src/modules/infrastructure/clusters/utils/name-servers.core';
import {
  parseServerAnswer,
  rescueScript,
} from 'src/modules/name-servers/name-servers.scripts';
import {
  CLUSTER_DNS_AGAIN_SCRIPT,
  LOOK_SCRIPT,
  OTHER_SERVERS_SCRIPT,
  RescueLook,
  RescuePlan,
  parseLook,
  parseOthers,
  rescuePlan,
  throughTheCluster,
} from 'src/modules/name-servers/name-servers-rescue.scripts';

/** Runs a script as root on the server the cluster is reached through. */
export type OnServer = (script: string, limitMs: number) => Promise<string>;

const MINUTE = 60_000;

export async function lookAtNames(on: OnServer): Promise<RescueLook> {
  const look = parseLook(await on(LOOK_SCRIPT, 3 * MINUTE));
  if (!look) throw new Error('The server did not say which ones it uses.');
  return look;
}

/** What somebody asked for goes ahead even when names are found. */
export function planFor(
  look: RescueLook,
  asked: NameServersChoice | null,
): RescuePlan | { kind: 'asked'; choice: NameServersChoice } {
  return asked ? { kind: 'asked', choice: asked } : rescuePlan(look);
}

/** The same choice as `--to` and `set` read it. */
export function written(choice: NameServersChoice): string {
  if (choice.source === 'provider') return PROVIDER_NAME_SERVERS;
  return readyChoiceOf(choice)?.id ?? choice.servers.join(',');
}

export interface Rescued {
  /** Whether applications find names now. */
  names: boolean;
  /** What is left to know or to do. */
  left: string[];
}

/** This server first: with it, the cluster itself can work again and reach the others. */
export async function rescueNames(
  on: OnServer,
  choice: NameServersChoice | null,
  tell: (line: string) => void,
): Promise<Rescued> {
  const left: string[] = [];
  const script = choice
    ? rescueScript(`rescue-${randomBytes(4).toString('hex')}`, choice)
    : null;
  if (script && choice) {
    tell(`This server now asks ${describeNameServers(choice)}`);
    const went = parseServerAnswer(await on(script, 4 * MINUTE));
    if (went.kind !== 'changed') {
      throw new Error(
        went.kind === 'back'
          ? `The server went back to what it had: ${went.why}.`
          : 'The server did not say how it went. Run this again.',
      );
    }
  }
  const others = parseOthers(await on(OTHER_SERVERS_SCRIPT, MINUTE));
  if (!others.answers) {
    left.push(
      `The cluster does not answer on this server yet. Wait a few minutes, then run \`flui dns resolvers restore${choice ? ` --to ${written(choice)}` : ''}\`, so that its applications and its other servers follow.`,
    );
    return { names: false, left };
  }
  if (script) {
    for (const server of others.ready) {
      tell(`Changing ${server}`);
      const name = `flui-name-servers-${randomBytes(4).toString('hex')}`;
      const said = await on(
        throughTheCluster(name, server, script),
        5 * MINUTE,
      ).catch(() => '');
      const went = parseServerAnswer(said);
      if (went.kind !== 'changed') {
        left.push(
          `${server} keeps what it had${went.kind === 'back' ? `: ${went.why}` : ''}.`,
        );
      }
    }
    for (const server of others.away) {
      left.push(`${server} does not answer and keeps what it had.`);
    }
  }
  tell('Applications take them');
  const said = await on(CLUSTER_DNS_AGAIN_SCRIPT, 3 * MINUTE);
  return { names: said.includes('NAMES yes'), left };
}
