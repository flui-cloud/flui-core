import {
  NameServersChoice,
  PROVIDER_NAME_SERVERS,
  describeNameServers,
} from '../infrastructure/clusters/utils/name-servers.core';

export type ChangePhase =
  | 'trying'
  | 'servers'
  | 'applications'
  | 'undoing'
  | 'done'
  | 'undone';

export type ServerProgress = 'waiting' | 'changed' | 'back' | 'not_back';

/** What an operation keeps, enough to go on with after the API restarts. */
export interface ChangeState {
  changeId: string;
  phase: ChangePhase;
  before: NameServersChoice;
  wanted: NameServersChoice;
  /** What every server found before the change, and has to find after it. */
  names?: string[];
  /** One after the other, in this order. */
  servers: { name: string; progress: ServerProgress }[];
  /** Somebody put name servers back over SSH meanwhile, and those stay. */
  rescued?: boolean;
  /** Why it is going back, or went. */
  why?: string;
  /** What is left to know once it is over. */
  notes: string[];
  by?: string | null;
}

/** What one server said when it tried them. */
export interface Asked {
  /** By address, or `provider`. */
  answers: Record<string, boolean>;
  /** The other names of this installation it finds today. */
  today: string[];
  /** Those that all the ones it asks today find, so no change may lose them. */
  steady: string[];
  /** Those of them that one that answers does not find. */
  misses: { address: string; name: string }[];
}

/** What every server finds today, besides the name they are all tried with. */
export function foundEverywhere(asked: Record<string, Asked>): string[] {
  const [first, ...others] = Object.values(asked);
  return (first?.steady ?? []).filter((name) =>
    others.every((one) => one.steady.includes(name)),
  );
}

/** The new ones have to answer everywhere; one that was there already may be the broken one. */
export function newServers(
  before: NameServersChoice,
  wanted: NameServersChoice,
): string[] {
  if (wanted.source === 'provider') return [PROVIDER_NAME_SERVERS];
  const had = before.source === 'addresses' ? before.servers : [];
  return wanted.servers.filter((one) => !had.includes(one));
}

/** Why nothing may be changed, after asking from every server; null when it may. */
export function refusedBy(
  state: Pick<ChangeState, 'before' | 'wanted'>,
  asked: Record<string, Asked>,
): string | null {
  const nobody: string[] = [];
  const added = newServers(state.before, state.wanted);
  const all = state.wanted.source === 'provider' ? added : state.wanted.servers;
  for (const one of added) {
    const without = Object.keys(asked).filter(
      (name) => !asked[name].answers[one],
    );
    if (!without.length) continue;
    return `${calledOut(one)} does not answer ${from(without)}. Nothing was changed.`;
  }
  for (const [name, said] of Object.entries(asked)) {
    if (!all.some((one) => said.answers[one])) nobody.push(name);
  }
  if (nobody.length) {
    return `None of the name servers would answer ${from(nobody)}. Nothing was changed.`;
  }
  return lostBy(added, all, asked);
}

/** A name of this installation that is found today and would not be any more. */
function lostBy(
  added: string[],
  all: string[],
  asked: Record<string, Asked>,
): string | null {
  for (const [server, said] of Object.entries(asked)) {
    const misses = (address: string, name: string) =>
      said.misses.some((one) => one.address === address && one.name === name);
    for (const name of said.today) {
      // One that only some find today may stay so, as long as one still does.
      const blind =
        said.steady.includes(name) && added.find((one) => misses(one, name));
      if (blind) {
        return `${calledOut(blind)} does not find ${name} from ${server}, which finds it today. Nothing was changed.`;
      }
      if (!all.some((one) => said.answers[one] && !misses(one, name))) {
        return `None of the name servers would find ${name} from ${server}, which finds it today. Nothing was changed.`;
      }
    }
  }
  return null;
}

const calledOut = (address: string): string =>
  address === PROVIDER_NAME_SERVERS
    ? "The provider's own name server"
    : address;

const from = (names: string[]): string =>
  names.length > 3
    ? `from ${names.slice(0, 3).join(', ')} and ${names.length - 3} more`
    : `from ${names.join(', ')}`;

export const nextServer = (state: ChangeState): string | null =>
  state.servers.find((one) => one.progress === 'waiting')?.name ?? null;

/** Every server the change may have reached, the last one first. */
export const toPutBack = (state: ChangeState): string[] =>
  state.servers
    .filter((one) => one.progress === 'changed' || one.progress === 'not_back')
    .map((one) => one.name)
    .reverse();

export function withProgress(
  state: ChangeState,
  name: string,
  progress: ServerProgress,
): ChangeState {
  const known = state.servers.some((one) => one.name === name);
  return {
    ...state,
    servers: known
      ? state.servers.map((one) =>
          one.name === name ? { ...one, progress } : one,
        )
      : [...state.servers, { name, progress }],
  };
}

/** Servers that joined while the others changed, and still ask the earlier ones. */
export function withNewcomers(state: ChangeState, now: string[]): ChangeState {
  return now
    .filter((name) => !state.servers.some((one) => one.name === name))
    .reduce((kept, name) => withProgress(kept, name, 'waiting'), state);
}

export function changeProgress(state: ChangeState): number {
  const all = state.servers.length || 1;
  const done = state.servers.filter((one) => one.progress === 'changed').length;
  switch (state.phase) {
    case 'trying':
      return 5;
    case 'servers':
      return 10 + Math.round((70 * done) / all);
    case 'applications':
      return 85;
    case 'undoing':
      return 90;
    default:
      return 100;
  }
}

/** One plain line for whoever follows it. */
export function changeMessage(state: ChangeState): string {
  const all = state.servers.length;
  const done = state.servers.filter((one) => one.progress === 'changed').length;
  switch (state.phase) {
    case 'trying':
      return 'Trying the new name servers from every server';
    case 'servers': {
      const next = nextServer(state);
      return next
        ? `Changing ${next} (${done + 1} of ${all})`
        : 'Every server asks the new name servers';
    }
    case 'applications':
      return 'Applications take the new name servers; checking that names are found';
    case 'undoing':
      return 'Names stopped being found: putting the earlier name servers back';
    case 'undone':
      return state.why ?? 'The earlier name servers are back';
    case 'done':
      return `Names are now looked up through ${describeNameServers(state.wanted)}.`;
  }
}

/** What is said at the end of a change that went back. */
export function wentBack(state: ChangeState): string {
  const stuck = state.servers
    .filter((one) => one.progress === 'not_back')
    .map((one) => one.name);
  const why = state.why ?? 'Names stopped being found';
  if (state.rescued) {
    return `${why}. The ones put back then stay. Choose them here too, so that servers added later get the same.`;
  }
  return stuck.length
    ? `${why}. The earlier name servers are back, except on ${stuck.join(', ')}: Flui could not reach ${stuck.length === 1 ? 'it' : 'them'}.`
    : `${why}. The earlier name servers (${describeNameServers(state.before)}) are back everywhere.`;
}
