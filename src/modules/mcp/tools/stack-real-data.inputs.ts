import { z } from 'zod';
import { component } from './stack-copy.inputs';

export const dataKeys = z
  .array(
    z.object({
      component,
      name: z
        .string()
        .min(1)
        .max(255)
        .describe('The variable, as realData.dataKeys of the plan lists it.'),
      use: z
        .enum(['new', 'reencrypt', 'original'])
        .describe(
          'new: what it protects cannot be read in the copy. reencrypt: the steps of copied data write it again with the new one. original: the copy is given the key of the original.',
        ),
    }),
  )
  .max(100)
  .optional()
  .describe(
    'What the USER chose for the keys some of the data can only be read with. One left out is new.',
  );

const dataChoice = {
  component: component.describe(
    'A component, as realData.choices of the plan lists it.',
  ),
  use: z
    .enum(['copy', 'empty'])
    .describe('copy: its data is copied. empty: it starts as a new one.'),
  from: z
    .enum(['live', 'backup'])
    .optional()
    .describe(
      'With copy. live, or nothing: from the original as it is now. backup: from one of its backups, where origins of the plan has it.',
    ),
  fresh: z
    .boolean()
    .optional()
    .describe(
      'With backup, in place of artifactId and at: a new backup of the original is taken first, and stays among its others. Only where newBackup.possible of the plan is true; its reason says why not.',
    ),
  artifactId: z
    .uuid()
    .optional()
    .describe(
      'With backup: which one, from backups of the plan. Left out, the last before at, or the last of all.',
    ),
  at: z
    .string()
    .max(40)
    .optional()
    .describe(
      'With backup, and only where moments of the plan is true: the moment the data is brought to, with its zone, as 2026-12-20T10:00:00Z.',
    ),
};

export const databases = z
  .array(z.object(dataChoice))
  .max(100)
  .optional()
  .describe(
    'Only to see what another choice would be. One left out is copied, except Redis and Valkey, which start empty because they may hold work that waits to be done, the messages of Kafka and NATS for the same reason, the secrets of OpenBao, and the files and SQLite databases of an application of the catalog, where Flui knows what is on its volume, which are not of one moment. Those three a user can only have copied in the dashboard or with --data of the CLI. With any from a backup, all that are left out start empty. Any other volume, such as that of an application built from a repository, starts empty too: onlyStopped of its choice is true, and it is copied only with the original stopped, which a user asks for in the dashboard or with --stop-original of the CLI, unless stopRefused of its choice says why it cannot be now.',
  );

const SAID_BY_A_PERSON =
  'Messages, secrets and files are only copied when a person asks for them in the dashboard, or with --data of the CLI.';

/** What has to be said by name has no place here: a person says it, elsewhere. */
export const databasesConfirmed = z
  .array(
    z.strictObject(
      {
        ...dataChoice,
        artifactId: dataChoice.artifactId.describe(
          'With backup, unless fresh: the one the plan shows. Never left out, because a newer one may have been taken since.',
        ),
      },
      {
        error: (issue) =>
          issue.code === 'unrecognized_keys'
            ? `Unknown in a choice of data: ${issue.keys.join(', ')}. It takes ${Object.keys(dataChoice).join(', ')}. ${SAID_BY_A_PERSON}`
            : undefined,
      },
    ),
  )
  .max(100)
  .optional()
  .describe(
    'What the plan showed and the USER agreed to: every one of its choices, with component, use, from, fresh, artifactId and at as they are there. One that is missing is refused. Needed when the copy is on another cluster than the original.',
  );

const LEFT_TO_FLUI =
  'it is what the plan without them says, from the original as it is now, and on another cluster than the original it is refused';

export const ownChoice = (command: string, without = LEFT_TO_FLUI) =>
  `Send every one of choices of the plan in databases, as it was shown; without databases ${without}. ${SAID_BY_A_PERSON} Where confirm of a choice in the plan is not null or onlyStopped is true, send that one as empty and tell the user, whose command is ${command}. `;

export const realDataConfirmed = {
  dataKeys,
  confirm: z
    .string()
    .min(1)
    .max(255)
    .describe(
      'The name of the stack the data comes from, as the USER wrote it to confirm that real data is copied. Never fill it in yourself.',
    ),
  databases: databasesConfirmed,
  withoutAnonymization: z
    .boolean()
    .optional()
    .describe(
      'true only when the USER accepted that the databases in notAnonymized are used as they are, names and addresses of people included.',
    ),
  uncheckedBackups: z
    .boolean()
    .optional()
    .describe(
      'true only when the USER accepted that the backups of the databases in uncheckedBackups are tried although nobody can tell whether they fit, and that what the copy holds now is removed first.',
    ),
};

export const REAL_DATA =
  'Only when the user asked for real data in so many words, and never to get around an empty database: sample data goes in flui.yaml. The caller needs the right to copy the data of the original, which a key limited to some permissions never has. ';

export const STOP =
  'realData.stop says how long the original would be stopped so that its files and its databases are of one moment. Say it to the user and never do it for them: only a person can ask for that, in the dashboard or with --stop-original of the command. ';
