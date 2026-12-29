import { Flags } from '@oclif/core';
import { confirmByTypingPrompt, confirmPrompt } from './prompts';
import type {
  DataChoice,
  DataKeyChoice,
  RealDataConfirmed,
  RealDataPlan,
} from './stack-copy-client';
import { placeOf } from './stack-copy-input';

const KEY_USES = ['new', 'reencrypt', 'original'] as const;
const DATA_USES = ['copy', 'empty'] as const;
/** Copied like any other, and said by name because of what it is. */
const HELD = ['messages', 'secrets', 'approximate'] as const;
/** In place of which backup: one that is taken for the copy. */
const NEW = 'new';
/** `backup`, which one, and the moment it is brought to. */
const BACKUP = /^backup(?::([^@]+))?(?:@(.+))?$/;

const FILL =
  'Fill it with the data the original has now. PostgreSQL and MariaDB can also come from a backup of it, the only way to a copy on another cluster. Copied without being asked for: PostgreSQL, MariaDB, FerretDB, Garage, ClickHouse, OpenSearch and Meilisearch. Only when --data asks for them: Redis, Valkey, the messages of Kafka and NATS, the secrets of OpenBao, and the files and SQLite databases of an application of the catalog, where Flui knows what is on its volume. Any other volume, such as that of an application built from a repository, only when --data asks for it and with --stop-original. Never copied: the messages of RabbitMQ. The plan says what is copied. What no step makes anonymous stays as it is, and the plan says so. Only for who may copy its data. Nothing of it runs until the steps flui.yaml has for copied data are over';

const dataFlag = (leftOut: string) =>
  Flags.string({
    multiple: true,
    dependsOn: ['with-data'],
    description: `Whether the data of a component is copied or it starts empty, as cache=copy or db=empty. For PostgreSQL and MariaDB also db=backup for the last backup, db=backup:<id> for that one, db=backup:new for one taken now, before anything of the copy changes, and db=backup@2026-12-20T10:00:00Z for the last before a moment, brought to it. The messages of Kafka and NATS, whose work the copy may do again, are asked for as events=messages, and the secrets of OpenBao, which whoever uses the copy can read, as vault=secrets. The files and SQLite databases of an application of the catalog, where Flui knows what is on its volume, are asked for as web=approximate: they are taken while it goes on using them, so they are not all of the same moment. Any other volume is asked for as web=copy, and needs --stop-original. ${leftOut}`,
  });

const dataKeyFlag = (leftOut: string) =>
  Flags.string({
    multiple: true,
    dependsOn: ['with-data'],
    description: `What to do with a key some of the data can only be read with, as component.VARIABLE=new, =reencrypt or =original. ${leftOut}`,
  });

/** What goes with taking the data of the original into a temporary instance. */
export const realDataFlags = {
  'with-data': Flags.boolean({
    default: false,
    description: `${FILL}, and it never reaches the internet`,
  }),
  data: dataFlag(
    'Left out, everything is copied but Redis and Valkey, which may hold work that waits to be done, messages, secrets and files; with a backup it starts empty',
  ),
  'data-key': dataKeyFlag('Left out, it is new'),
  'not-anonymized': Flags.boolean({
    default: false,
    dependsOn: ['with-data'],
    description:
      'Accept that the data no step is declared as anonymizing is used as it is, names and addresses of people included',
  }),
  'unchecked-backup': Flags.boolean({
    default: false,
    dependsOn: ['with-data'],
    description:
      'Try a backup although nobody can tell whether it fits. What the copy holds now is removed first, and does not come back',
  }),
  'stop-original': Flags.integer({
    min: 1,
    dependsOn: ['with-data'],
    description:
      'Stop the applications of the original while the last of its files and all of its databases are copied, so that they are of one moment. Whoever uses them finds them not answering meanwhile. After 15 minutes they start again all the same. Only two things make it longer: Flui itself stops, or one that keeps files does not close or its server does not answer, which is waited for up to an hour. It takes the minutes the plan says it would be stopped for, and is refused when it would take longer. Needed to copy files Flui does not recognise. Left out, nothing of the original stops',
  }),
  confirm: Flags.string({
    dependsOn: ['with-data'],
    description:
      'The name of the stack the data comes from, typed to confirm the copy. Needed with --yes',
  }),
};

/** Into a permanent copy, which nothing keeps apart. */
export const cloneDataFlags = {
  ...realDataFlags,
  'with-data': Flags.boolean({
    default: false,
    description: `${FILL}. Once it runs, it can send email, take payments and call other services with that data`,
  }),
};

/** Where it stopped, what was chosen the first time still holds. */
export const retryDataFlags = {
  ...cloneDataFlags,
  data: dataFlag(
    'Left out, it is as it was chosen when the copy was asked for',
  ),
  'data-key': dataKeyFlag(
    'Without this flag, all of them are as they were chosen when the copy was asked for',
  ),
};

export interface RealDataFlags {
  'with-data': boolean;
  data?: string[];
  'data-key'?: string[];
  'not-anonymized': boolean;
  'unchecked-backup'?: boolean;
  'stop-original'?: number;
  confirm?: string;
  yes: boolean;
}

type Confirmed = Pick<
  RealDataConfirmed,
  | 'confirm'
  | 'withoutAnonymization'
  | 'uncheckedBackups'
  | 'databases'
  | 'stopOriginal'
>;

export function dataKeysIn(flags: RealDataFlags): DataKeyChoice[] {
  return (flags['data-key'] ?? []).map((flag) => {
    const at = flag.lastIndexOf('=');
    const use = KEY_USES.find((u) => u === flag.slice(at + 1));
    if (at < 0 || !use) {
      throw new Error(
        `--data-key takes a component, a variable and what to do with it, ${KEY_USES.join(', ')}: --data-key api.SALT_KEY=reencrypt (got "${flag}")`,
      );
    }
    const [component, name] = placeOf(flag.slice(0, at), '--data-key');
    return { component, name, use };
  });
}

export function databasesIn(flags: RealDataFlags): DataChoice[] {
  return (flags.data ?? []).map((flag) => {
    const at = flag.lastIndexOf('=');
    const component = flag.slice(0, at);
    const said = flag.slice(at + 1);
    const confirm = HELD.find((h) => h === said);
    const use = confirm ? 'copy' : DATA_USES.find((u) => u === said);
    const backup = BACKUP.exec(said);
    if (at < 1 || (!use && !backup)) {
      throw new Error(
        `--data takes a component and one of ${[...DATA_USES, ...HELD].join(', ')} or backup: --data cache=copy, --data db=backup:<id> or --data db=backup@2026-12-20T10:00:00Z (got "${flag}")`,
      );
    }
    if (use) return { component, use, ...(confirm && { confirm }) };
    const [, artifactId, moment] = backup;
    return {
      component,
      use: 'copy',
      from: 'backup',
      ...(artifactId === NEW ? { fresh: true } : {}),
      ...(artifactId && artifactId !== NEW ? { artifactId } : {}),
      ...(moment ? { at: moment } : {}),
    };
  });
}

/**
 * The choice as the plan has it, all of it: what can be copied and was not
 * shown is then refused instead of being taken along. What has to be said by
 * name is said only where `named` does.
 */
export const choicesIn = (
  { choices }: RealDataPlan,
  named: DataChoice[] = [],
): DataChoice[] =>
  choices.map(({ component, use, from, fresh, artifactId, at }) => {
    const said = named.find(
      (n) => n.component === component && n.confirm,
    )?.confirm;
    return {
      component,
      use,
      ...(from ? { from } : {}),
      ...(fresh ? { fresh } : {}),
      ...(artifactId ? { artifactId } : {}),
      ...(at ? { at } : {}),
      ...(use === 'copy' && said && { confirm: said }),
    };
  });

const BRINGS: Record<string, string> = {
  messages:
    'copies its messages. The copy may do again the work that waits in them: send email, charge people, call other services',
  secrets:
    'copies every secret in it. Whoever may use the copy can read them, and open what they open',
  approximate:
    'copies its files while it goes on using them. They are not all of the same moment, and may not match what its database says',
};

/** What the flags alone say, for when nobody is asked. */
export const confirmedBy = (flags: RealDataFlags): Confirmed | null =>
  flags.confirm
    ? {
        confirm: flags.confirm,
        withoutAnonymization: flags['not-anonymized'],
        ...(flags['unchecked-backup'] ? { uncheckedBackups: true } : {}),
        ...(flags['stop-original'] && {
          stopOriginal: flags['stop-original'],
        }),
      }
    : null;

/** Said before anything is asked of the API: who answers no question has to have answered them all. */
export function assertConfirmed(flags: RealDataFlags): void {
  if (flags['with-data'] && flags.yes && !flags.confirm) {
    throw new Error(
      '--with-data copies real data. With --yes, add --confirm and the name of the stack it comes from.',
    );
  }
}

function assertStopFits(
  stop: RealDataPlan['stop'],
  minutes: number | undefined,
): void {
  if (!minutes) return;
  if (stop && !stop.possible) {
    throw new Error(`The original is not stopped for it. ${stop.reason}`);
  }
  if (stop?.minutes > minutes) {
    throw new Error(
      `The original would be stopped for about ${stop.minutes} minutes. To say that it may be: --stop-original ${stop.minutes}`,
    );
  }
}

/** What has to be said by name, added to `named` as it is agreed to. False when it is not. */
async function saysHeld(
  choices: RealDataPlan['choices'],
  named: DataChoice[],
  flags: RealDataFlags,
): Promise<boolean> {
  for (const { component, use, confirm: held } of choices) {
    if (use !== 'copy' || !held) continue;
    // Taken with the original stopped, they are of one moment.
    if (flags['stop-original'] && held === 'approximate') continue;
    const said = named.find((n) => n.component === component);
    if (said?.confirm === held) continue;
    const what = `${component}: this ${BRINGS[held] ?? `copies its ${held}`}.`;
    if (flags.yes) {
      throw new Error(
        `${what} With --yes, say it: --data ${component}=${held}`,
      );
    }
    if (!(await confirmPrompt(`   ${what} Copy them?`, false))) return false;
    named.push({ component, use, confirm: held });
  }
  return true;
}

/** Said before anything is asked: a yes to the rest would be of no use. */
function assertStopped(
  { choices, stop }: RealDataPlan,
  flags: RealDataFlags,
): void {
  if (flags['stop-original'] || !stop?.possible) return;
  const only = choices.filter((c) => c.use === 'copy' && c.onlyStopped);
  if (!only.length) return;
  const names = only.map((c) => c.component).join(', ');
  throw new Error(
    `Flui does not know what the files of ${names} are, so it copies them only with the original stopped, for about ${stop.minutes} minutes. To say that it may be: --stop-original ${stop.minutes}. To start without them: --data ${only[0].component}=empty`,
  );
}

const letsItStop = (stop: RealDataPlan['stop']): Promise<boolean> =>
  confirmPrompt(
    `   ${stop.applications.join(', ')} of the original will not answer for about ${stop.minutes} minutes. After ${stop.mostMinutes} they start again all the same, unless Flui itself stops, or one that keeps files does not close, which is waited for up to an hour. Stop them?`,
    false,
  );

/** What a person has to say of the data, on top of the copy itself. Null when they do not. */
export async function confirmRealData(
  plan: RealDataPlan,
  flags: RealDataFlags,
): Promise<Confirmed | null> {
  const { confirm, notAnonymized, uncheckedBackups = [], choices, stop } = plan;
  const named = databasesIn(flags);
  const stopOriginal = flags['stop-original'];
  assertStopFits(stop, stopOriginal);
  assertStopped(plan, flags);
  if (!(await saysHeld(choices, named, flags))) return null;
  let asItIs = flags['not-anonymized'];
  if (notAnonymized.length && !asItIs && !flags.yes) {
    asItIs = await confirmPrompt(
      `   No step is declared as anonymizing the data of ${notAnonymized.join(', ')}. Copy it as it is, names and addresses of people included?`,
      false,
    );
    if (!asItIs) return null;
  }
  let untold = !!flags['unchecked-backup'];
  if (uncheckedBackups.length && !untold && !flags.yes) {
    untold = await confirmPrompt(
      `   Nobody can tell whether the backup of ${uncheckedBackups.join(', ')} fits before it is loaded. Try it all the same? What this copy holds now is removed first, and does not come back`,
      false,
    );
    if (!untold) return null;
  }
  if (stopOriginal && !flags.yes && !(await letsItStop(stop))) return null;
  if (!flags.confirm) {
    const typed = await confirmByTypingPrompt(
      `   This copies real data. Type ${confirm} to go on`,
      confirm,
    );
    if (!typed) return null;
  }
  return {
    confirm: flags.confirm ?? confirm,
    withoutAnonymization: asItIs,
    databases: choicesIn(plan, named),
    ...(untold ? { uncheckedBackups: true } : {}),
    ...(stopOriginal && { stopOriginal }),
  };
}
