import { StackInstanceState } from '../core/stack-instance-state.core';
import type { StackInstanceEntity } from '../entities/stack-instance.entity';
import type { StackPullRequestEntity } from '../entities/stack-pull-request.entity';
import type { StackEntity } from '../entities/stack.entity';
import { commitOf, goesAwayAt, waitOf } from './stack-previews.core';

type Row = Pick<
  StackPullRequestEntity,
  | 'number'
  | 'open'
  | 'closedAt'
  | 'headSha'
  | 'settledSha'
  | 'wantedAs'
  | 'work'
  | 'instanceId'
  | 'note'
  | 'publicNote'
>;

export interface PreviewSaid {
  body: string;
  status: {
    state: 'pending' | 'success' | 'failure';
    context: string;
    description: string;
  } | null;
  /** Not worth a comment of its own: only one that is there already says it. */
  quiet: boolean;
}

export type PreviewLive = Pick<
  StackInstanceEntity,
  'state' | 'versions' | 'expiresAt' | 'asleep'
> & {
  /** Stopped before it was ever ready: another commit starts it over. */
  unused?: boolean;
  /** Its addresses ask nobody to sign in. */
  open?: boolean;
};

export const markOf = (stackId: string): string =>
  `<!-- flui-preview:${stackId} -->`;

const short = (sha: string): string => `\`${sha.slice(0, 7)}\``;

/** A name somebody chose, which GitHub would otherwise read as a link or a mention. */
export const quoted = (name: string): string =>
  `\`${name.replaceAll(/[`\s]+/g, ' ').trim()}\``;

const day = (at: Date): string =>
  `${at.toISOString().slice(0, 16).replace('T', ' ')} UTC`;

/**
 * What Flui writes on a pull request, which anybody may be able to read: never
 * an error as it came, an output, or a name from outside the stack.
 */
export function previewSaid(
  stack: Pick<StackEntity, 'id' | 'name' | 'slug' | 'previews'>,
  row: Row,
  live: PreviewLive | null,
  addresses: Array<{ component: string; url: string }>,
): PreviewSaid {
  const { title, lines, state, quiet = false } = told(stack, row, live);
  const isThere =
    live?.state === StackInstanceState.READY ||
    live?.state === StackInstanceState.ASLEEP;
  const body = [
    markOf(stack.id),
    `**Flui preview of ${quoted(stack.name)}: ${title}**`,
    ...(row.open && isThere && addresses.length
      ? [
          `${live.open ? 'Open it here. Anybody who has an address can:' : 'Open it here, after signing in to Flui:'}\n${addresses.map((a) => `- ${quoted(a.component)}: ${a.url}`).join('\n')}`,
        ]
      : []),
    ...lines,
    ...(live ? [whenItGoes(row, live, stack.previews)] : []),
  ].join('\n\n');
  return {
    body,
    quiet,
    status: state && {
      state,
      context: `Flui preview (${stack.slug})`,
      description: `${title[0].toUpperCase()}${title.slice(1)}`
        .replaceAll('`', '')
        .slice(0, 140),
    },
  };
}

function whenItGoes(
  row: Row,
  live: PreviewLive,
  previews: StackEntity['previews'],
): string {
  // Its time is up, and it stays until somebody looks at its last backup.
  if (live.asleep?.forLastBackup) return 'It is temporary, and goes away soon.';
  const goes = `It is temporary: it goes away by itself on ${day(goesAwayAt(row, live, previews))}`;
  return previews?.lastBackup ? `${goes}.` : `${goes}, with the data in it.`;
}

interface Told {
  title: string;
  lines: string[];
  state?: PreviewSaid['status']['state'];
  quiet?: boolean;
}

/** The last commit, and what runs of it. */
interface Seen {
  head: string;
  /** Where to look at it in Flui. */
  inFlui: string;
  /** What another commit would do. */
  next: string;
  runs: string | null | undefined;
  /** What runs is of another commit. */
  behind: boolean | null;
}

function toldOfClosed(
  previews: StackEntity['previews'],
  row: Row,
  live: PreviewLive | null,
): Told {
  if (live && waitOf(previews) && !live.asleep?.forLastBackup) {
    const goes = goesAwayAt(row, live, previews);
    return {
      title: `closed, goes away on ${day(goes)}`,
      lines:
        goes < live.expiresAt
          ? ['Reopen the pull request before then to keep the instance.']
          : [],
      quiet: true,
    };
  }
  // Its instance may still be there, until its last backup is made.
  return live || previews?.lastBackup
    ? { title: 'the pull request is closed', lines: [], quiet: true }
    : { title: 'closed, and nothing of it runs', lines: [], quiet: true };
}

function told(
  { slug, previews }: Pick<StackEntity, 'slug' | 'previews'>,
  row: Row,
  live: PreviewLive | null,
): Told {
  if (!row.open) return toldOfClosed(previews, row, live);
  const head = short(row.headSha);
  const inFlui = `In Flui, open the previews of the stack, or run \`flui stack preview show ${slug}\`.`;
  const next = (live ? previews?.update : previews?.create)
    ? ' A new commit starts over.'
    : '';
  const runs = live && commitOf(live, row.number);
  const seen = {
    head,
    inFlui,
    next,
    runs,
    behind: live && runs !== row.headSha,
  };
  if (row.publicNote) return toldOfNote(row, live, seen);
  const over = row.settledSha === row.headSha;
  if (!over && !row.note && (row.work || row.wantedAs)) {
    return {
      title: `building ${head}`,
      lines:
        live?.state === StackInstanceState.READY && runs
          ? [`Until it is built, what runs is ${short(runs)}.`]
          : [],
      state: 'pending',
    };
  }
  return toldOfLive(previews, row, live, seen);
}

/** Why the last commit has no preview, or not yet. */
function toldOfNote(
  row: Row,
  live: PreviewLive | null,
  { head, inFlui, next, runs, behind }: Seen,
): Told {
  const still = `What runs is still ${short(runs ?? '')}.`;
  if (row.settledSha === row.headSha) {
    return {
      title: `no preview of ${head}`,
      lines: [row.publicNote, ...(behind ? [still] : []), `${inFlui}${next}`],
      state: 'failure',
    };
  }
  const isRunning = behind && live.state === StackInstanceState.READY;
  return {
    title: `${head} waits`,
    lines: [row.publicNote, ...(isRunning ? [still] : []), inFlui],
    state: 'pending',
  };
}

function howItWakes(
  { asleep, open }: PreviewLive,
  previews: StackEntity['previews'],
): string {
  const why = asleep?.by === 'idle' ? 'Nobody used it for a while. ' : '';
  if (!open) return `${why}It wakes up when it is opened, with the same data.`;
  const too = previews?.update ? ' A new commit wakes it too.' : '';
  return `${why}Opening it does not wake it. In Flui, wake it from the previews of the stack, or run \`flui stack instance wake\`: it has the same data.${too}`;
}

/** What is there says it: nothing waits, and nothing is being built. */
function toldOfLive(
  previews: StackEntity['previews'],
  row: Row,
  live: PreviewLive | null,
  { head, inFlui, next, runs, behind }: Seen,
): Told {
  switch (live?.state) {
    case StackInstanceState.REQUESTED:
    case StackInstanceState.PREPARING:
      return {
        title: `preparing ${short(runs ?? row.headSha)}`,
        lines: [],
        state: 'pending',
      };
    case StackInstanceState.READY:
      return {
        title: `ready at ${short(runs ?? row.headSha)}`,
        lines: behind
          ? [
              `The last commit, ${head}, is not in it: updating by itself is off.`,
            ]
          : [],
        state: behind ? undefined : 'success',
      };
    case StackInstanceState.ASLEEP:
      return {
        title: `asleep at ${short(runs ?? row.headSha)}`,
        lines: [howItWakes(live, previews)],
        state: behind ? undefined : 'success',
      };
    case StackInstanceState.FAILED:
      return {
        title: `${short(runs ?? row.headSha)} did not start`,
        lines: [`${inFlui} It says why, and can try again.${next}`],
        state: 'failure',
      };
    case StackInstanceState.NEEDS_CHECK:
      return {
        title: `${short(runs ?? row.headSha)} stopped half way`,
        lines: [
          `A step on its data did not end well, so nothing goes on by itself. ${inFlui}${live.unused ? next : ''}`,
        ],
        state: 'failure',
      };
    default:
      return {
        title: 'nothing runs for it now',
        lines: row.instanceId
          ? [
              `Its instance was removed, or came to its end.${previews?.create ? ' A new commit makes another one.' : ''}`,
            ]
          : [],
        quiet: true,
      };
  }
}
