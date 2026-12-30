import { FILES, StepFiles } from '../../step-scripts.core';
import {
  CopyInto,
  factsIn,
  whyNotCopied,
  whyRefused,
} from '../copy-scripts.core';
import { roomNeeded, sizeLabel } from '../real-data.core';
import { CopyRefused, EngineCopy } from './engine-copy';
import { type CopyNote, noteOf } from '../../../core/copy-notes.core';

/** What a datastore that is not dumped is copied with, by the tools its own image has. */
export interface CopyEngine {
  /** Where its own tools answer, which is not always the first port of its service. */
  port: number;
  /** The shell its image has. */
  shell: 'bash' | 'sh';
  /** Whether a step of a flui.yaml can change what is in it and check it. */
  takesSteps: boolean;
  /** A variable of the original that Flui itself has to read, or what it copies is of no use. */
  needs?: string;
  /** Asks the running original what there is to copy, and reads nothing of what people wrote. */
  look: string;
  /** From the original straight into the copy. */
  copy: string;
  /** What else the job reads besides the password of the copy. */
  files?: Record<string, string>;
  /** Null when Flui does not know how to sign in to the copy. */
  signIn(
    first: (...names: string[]) => string | undefined,
  ): Pick<CopyInto, 'user' | 'database' | 'password'> | null;
  /** What the person is told before asking for it. */
  noted: CopyNote[];
}

export const REFUSE = 'refuse() { echo "FLUI_COPY_REFUSED=$1"; exit 4; }';
/** For a failure that is named by whoever sees it, in place of the words of a program. */
export const FAIL = 'fail() { echo "FLUI_COPY_FAILED=$1"; exit 5; }';

export const waitFor = (ask: string): string[] => [
  'REACHED=""',
  `for _ in $(seq 1 30); do if ${ask} > /dev/null 2>&1; then REACHED=yes; break; fi; sleep 2; done`,
  'if [ -z "$REACHED" ]; then refuse unreachable; fi',
];

/** Never of a lower version than the original. */
export const notOlder = (original: string, copy: string): string =>
  String.raw`if [ "$(printf '%s\n%s\n' "$${original}" "$${copy}" | sort -V | head -n 1)" != "$${original}" ]; then refuse "version $${original} $${copy}"; fi`;

/**
 * What a pod prints is collected, and what a program answers may have the data
 * in it: only the lines the copy wrote on purpose get out.
 */
const quiet = (shell: CopyEngine['shell']): string =>
  [
    // On a line of its own, whatever a program left without an end before it.
    `{ ${shell} ${FILES}/copy 2>&1; printf '\\nFLUI_COPY_CODE=%s\\n' "$?"; } | {`,
    '  CODE=1',
    '  while IFS= read -r LINE; do',
    '    case "$LINE" in',
    '      FLUI_COPY_CODE=*) CODE="${LINE#*=}" ;;',
    String.raw`      FLUI_COPY_*) printf '%s\n' "$LINE" ;;`,
    '      *"No space left on device"* | *"could not extend"*) echo FLUI_COPY_REFUSED=room ;;',
    '    esac',
    '  done',
    '  exit "$CODE"',
    '}',
  ].join('\n');

export const lookScriptOf = ({ look, port }: CopyEngine): string =>
  [REFUSE, `export FLUI_DB_HOST=127.0.0.1 FLUI_DB_PORT=${port}`, look].join(
    '\n',
  );

const SIGNED_IN = `export FLUI_TO_USER="$(cat ${FILES}/to.user)" FLUI_TO_DB="$(cat ${FILES}/to.database)"`;

export const engineFiles = ({ copy, shell, files }: CopyEngine): StepFiles => ({
  ...files,
  copy: [REFUSE, FAIL, SIGNED_IN, copy].join('\n'),
  main: quiet(shell),
});

const said = (log: string, name: string): string | undefined =>
  new RegExp(`^FLUI_COPY_${name}=(.*)$`, 'm').exec(log)?.[1].trim();

const REASONS: Record<string, (rest: string) => string> = {
  changing: (rest) =>
    `"${rest}" kept being written to while it was read, so no copy of it at one moment could be made. Ask again when less is written there.`,
  outside: (rest) =>
    `"${rest}" uses another server, and its copy would too. Remove that from the original first, or leave this data out.`,
  unsupported: (rest) => `${rest} cannot be copied by Flui.`,
  big: (rest) =>
    `Its data is over ${rest}, which is the most Flui copies out of it while it runs.`,
  slow: (rest) =>
    `Reading its documents one by one would take about ${rest} minutes, which is too near the 30 a copy may take. Leave this data out.`,
  denied: () =>
    'The account Flui reads the original with may not read all of it. Give it that right, then ask again.',
  busy: () =>
    'The original kept refusing to be read, because it was short of memory. Ask again when less is asked of it, or give it more memory.',
  source: () =>
    'The original answered with an error while it was read, so the copy was not kept. Ask again. If it ends the same way, the log of the original says why.',
  locked: () =>
    'Something of the original was being changed, and the copy did not wait for it. Ask again when it is over.',
  refused: () =>
    'The database of the copy did not accept some of what is in the original.',
  removed: () =>
    'Something that was being copied was removed from the original meanwhile. Ask again.',
  stuck: () =>
    'The copy kept failing to store what it was given, most likely because its volume is full. Give the original a bigger volume, then ask again.',
  password: () =>
    'The original does not accept the password it was installed with, so Flui cannot read its data. Put that password back, then ask again.',
  lost: (rest) =>
    `Not all of "${rest}" reached the copy, so the copy was not kept. Ask again.`,
  other: () =>
    'The copy stopped before it was complete. Both databases answer now, so one of them may have restarted meanwhile. Ask again.',
  gone: () =>
    'The original, or the database of the copy, stopped answering while the data was copied.',
};

const NAMED = 5;
function aFewOf(rest: string): string {
  const names = rest.split(', ');
  if (names.length <= NAMED) return rest;
  return `${names.slice(0, NAMED).join(', ')} and ${names.length - NAMED} more`;
}

const NOTES: Record<string, (rest: string) => CopyNote> = {
  dotted: (rest) =>
    noteOf(
      'left_out',
      `${rest} is not copied: a name that begins with a dot is kept for what OpenSearch makes itself.`,
    ),
  models: (rest) =>
    noteOf(
      'pipelines_without_model',
      `models are not copied, and these pipelines use one: ${rest}. What goes through them fails in the copy until they are given a model there.`,
    ),
  unmeasured: (rest) =>
    noteOf(
      'copy_may_stop',
      `How long ${aFewOf(rest)} takes to read could not be estimated this time. If it turns out to be too long, the copy stops by itself and nothing of it is kept.`,
    ),
};

/** What the look found that the copy leaves out, or could not tell, for the person to know before asking. */
export const notesIn = (log: string): CopyNote[] =>
  [...log.matchAll(/^FLUI_COPY_NOTE=(\S+) (.*)$/gm)].flatMap(
    ([, what, rest]) => NOTES[what]?.(rest.trim()) ?? [],
  );

/** Said by the scripts of these engines, and by nobody else. Null for the rest. */
export function whyEngineStopped(log: string): string | null {
  if (said(log, 'GAVE_WAY')) return null;
  const why = said(log, 'REFUSED') ?? said(log, 'FAILED');
  const [code, ...rest] = (why ?? '').split(' ');
  return REASONS[code]?.(rest.join(' ')) ?? null;
}

const MIB = 1024 ** 2;
/** It passes from one to the other: nothing of it stays in the job. */
const MEMORY = { requests: 64 * MIB, limits: 512 * MIB };
const DISK = { requests: 16 * MIB, limits: 512 * MIB };

export const byScripts = (engine: CopyEngine): EngineCopy => ({
  defaultPort: engine.port,
  onlyThere: true,
  ...(engine.takesSteps ? { takesSteps: true } : {}),
  files: engineFiles(engine),
  look: async ({ ask, env }) => {
    if (engine.needs && !env.get(engine.needs)) {
      throw new CopyRefused(
        `Flui cannot read the ${engine.needs} of the original, and without it the applications of the copy could not be given keys that work there. Set it as a value of the application, then ask again.`,
      );
    }
    const script = Buffer.from(lookScriptOf(engine)).toString('base64');
    const answer = await ask([
      'sh',
      '-c',
      `${engine.shell} -c "$(echo ${script} | base64 -d)" 2>&1; exit 0`,
    ]);
    const refused = whyEngineStopped(answer) ?? whyRefused(answer);
    if (refused) throw new CopyRefused(refused);
    const facts = factsIn(answer);
    // Said last: without it the look ended before it was over.
    if (!facts?.major) throw new Error(answer.slice(-500));
    return {
      ...facts,
      noted: [...engine.noted, ...notesIn(answer)],
      tells: {},
      memory: MEMORY,
      disk: DISK,
      fills: roomNeeded(facts.bytes),
    };
  },
  signIn: (env) => {
    const into = engine.signIn((...names) =>
      names.map((n) => env.get(n)).find(Boolean),
    );
    return (
      into && {
        'to.user': into.user,
        'to.database': into.database,
        'to.password': into.password,
      }
    );
  },
  whyNot: (log) => whyEngineStopped(log) ?? (whyNotCopied(log, '') || null),
  howMuch: (log) => {
    const facts = factsIn(log);
    return facts ? `${sizeLabel(facts.bytes)}.` : '';
  },
});
