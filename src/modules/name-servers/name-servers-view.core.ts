import {
  NameServersChoice,
  SLOW_FOR_NEW_NAMES,
  describeNameServers,
  nameOfServer,
  readyChoiceOf,
  sameChoice,
  slowForNewNames,
} from '../infrastructure/clusters/utils/name-servers.core';
import type { OperationStatus } from '../infrastructure/servers/entities/infrastructure-operations.entity';
import { ServerProgress } from './name-servers-change.core';

export interface NameServerAnswer {
  address: string;
  /** Who runs it, when it is one of the public ones. */
  name: string | null;
  answers: boolean;
}

export interface ServerNames {
  server: string;
  /** False until the server has said which ones it uses. */
  reported: boolean;
  /** Whether it uses what the cluster is set to. */
  follows: boolean | null;
  source: 'addresses' | 'provider' | null;
  nameServers: NameServerAnswer[];
  /** Asked by the system of the server alone, never by applications. */
  alsoOverIpv6: NameServerAnswer[];
}

export interface NameServersChange {
  operationId: string;
  status: OperationStatus;
  progress: number;
  says: string;
  from: string;
  to: string;
  by: string | null;
  startedAt: string | null;
  endedAt: string | null;
  servers: { name: string; progress: ServerProgress }[];
  notes: string[];
}

export interface NameServersView {
  /** Null while nobody chose and no server has reported. */
  choice: NameServersChoice | null;
  says: string;
  /** The ready choice it corresponds to, if any. */
  ready: string | null;
  nameServers: { address: string; name: string | null }[];
  /** What to expect for certificates; null when there is nothing to say. */
  warning: string | null;
  canChange: boolean;
  /** Why it cannot be changed now. */
  whyNot: string | null;
  servers: ServerNames[];
  /** The change under way, or the last one. */
  change: NameServersChange | null;
}

/** One sample of what a server reports. */
export interface NameSample {
  node?: string;
  address?: string;
  position?: string;
  value: number;
}

export function serversNames(
  servers: string[],
  answers: NameSample[],
  own: NameSample[],
): ServerNames[] {
  return [...servers]
    .sort((a, b) => a.localeCompare(b))
    .map((server) => {
      const said = answers
        .filter((one) => one.node === server && one.address)
        .map((one) => ({ ...one, place: Number(one.position ?? 1) }))
        .sort((a, b) => a.place - b.place);
      const source = own.find((one) => one.node === server);
      const reported = !!source;
      const answer = (one: NameSample): NameServerAnswer => ({
        address: one.address as string,
        name: nameOfServer(one.address as string),
        answers: one.value === 1,
      });
      const nameServers = said.filter((one) => one.place > 0).map(answer);
      const uses = usedBy(source, nameServers);
      return {
        server,
        reported,
        follows: null,
        source: uses?.source ?? null,
        nameServers,
        alsoOverIpv6: said.filter((one) => one.place === 0).map(answer),
      };
    });
}

function usedBy(
  own: NameSample | undefined,
  nameServers: NameServerAnswer[],
): NameServersChoice | null {
  if (!own) return null;
  if (own.value === 1) return { source: 'provider' };
  return nameServers.length
    ? {
        source: 'addresses',
        servers: nameServers.map((one) => one.address),
      }
    : null;
}

const choiceIn = (one: ServerNames): NameServersChoice | null => {
  if (!one.source) return null;
  return one.source === 'provider'
    ? { source: 'provider' }
    : {
        source: 'addresses',
        servers: one.nameServers.map((each) => each.address),
      };
};

/** Says of a server whether it uses what the cluster is set to. */
export function against(
  one: ServerNames,
  choice: NameServersChoice,
): ServerNames {
  const uses = choiceIn(one);
  return { ...one, follows: uses ? sameChoice(uses, choice) : null };
}

/** A server says what it uses once a minute, and the measures take their time. */
const REPORTS_WITHIN_MS = 3 * 60_000;

/** Right after a change, what a server said before it is not taken for a fault. */
export function sinceTheChange(
  one: ServerNames,
  change: Pick<NameServersChange, 'endedAt'> | null,
  now: Date,
): ServerNames {
  const ended = change?.endedAt ? Date.parse(change.endedAt) : Number.NaN;
  const old = now.getTime() - ended < REPORTS_WITHIN_MS;
  if (!old || one.follows !== false) return one;
  return {
    ...one,
    reported: false,
    follows: null,
    source: null,
    nameServers: [],
    alsoOverIpv6: [],
  };
}

/** What a cluster older than the choice uses, as its first server finds it. */
export function foundChoice(
  first: string | undefined,
  servers: ServerNames[],
): NameServersChoice | null {
  const one =
    servers.find((s) => s.server === first && s.reported) ??
    servers.find((s) => s.reported);
  return one ? choiceIn(one) : null;
}

export function nameServersView(facts: {
  choice: NameServersChoice | null;
  servers: ServerNames[];
  whyNot: string | null;
  change: NameServersChange | null;
}): NameServersView {
  const { choice } = facts;
  return {
    choice,
    says: choice ? describeNameServers(choice) : 'Not reported yet',
    ready: choice ? (readyChoiceOf(choice)?.id ?? null) : null,
    nameServers:
      choice?.source === 'addresses'
        ? choice.servers.map((address) => ({
            address,
            name: nameOfServer(address),
          }))
        : [],
    warning: choice && slowForNewNames(choice) ? SLOW_FOR_NEW_NAMES : null,
    canChange: !facts.whyNot,
    whyNot: facts.whyNot,
    servers: facts.servers,
    change: facts.change,
  };
}
