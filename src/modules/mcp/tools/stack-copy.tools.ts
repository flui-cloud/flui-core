import { z } from 'zod';
import { MCP_SCOPE } from '../constants/mcp-scopes';
import { defineTool, ToolDef } from './mcp-tool.util';
import { untrustedDeep } from './untrusted-text';

const enc = encodeURIComponent;
const TEXT_MAX = 1000;
const stackAt = (projectId: string, stackId: string) =>
  `/projects/${enc(projectId)}/stacks/${enc(stackId)}`;
const instanceAt = (projectId: string, instanceId: string) =>
  `/projects/${enc(projectId)}/stack-instances/${enc(instanceId)}`;

const projectId = z.uuid().describe('Project id, from project_list.');
const stackId = z
  .uuid()
  .describe(
    'Id of a saved stack, from stack_list: one listed with saved true.',
  );
const copyId = z
  .uuid()
  .describe('Id of the NEW stack, as stack_clone answered it.');
const instanceId = z
  .uuid()
  .describe('Id of the temporary instance, from stack_instance_list.');
const component = z.string().min(1).max(255);

const versions = z
  .array(
    z.object({
      component: component.describe('The component, by its name in the stack.'),
      from: z.enum(['branch', 'tag', 'commit', 'pull_request', 'artifact']),
      ref: z
        .string()
        .min(1)
        .max(500)
        .describe(
          'The branch, tag, commit, pull request number, or image digest (sha256:…) for artifact.',
        ),
    }),
  )
  .min(1)
  .max(100);

/** There is no place for a value here: an argument is read by the model. */
const answers = z
  .array(
    z.object({
      component,
      name: z
        .string()
        .min(1)
        .max(255)
        .describe('The variable or field, as the plan lists it.'),
      use: z
        .enum(['source', 'nothing'])
        .describe(
          'source: the copy may use the same outside address as the original. nothing: the copy goes without it.',
        ),
    }),
  )
  .max(1000)
  .optional()
  .describe(
    'What the user said of the entries of toConfirm and needed. Never a value: the plan description says how a value is given.',
  );

const dependencyChoices = z
  .array(
    z.object({
      name: component.describe('The shared dependency, by its name.'),
      applicationId: z
        .uuid()
        .optional()
        .describe('The application the copy uses. Give this or address.'),
      address: z
        .string()
        .max(500)
        .optional()
        .describe('A host or URL. Never with a user, a password or a query.'),
    }),
  )
  .max(100)
  .optional()
  .describe('For each shared dependency the stack asks a copy about.');

const choices = {
  versions: versions
    .optional()
    .describe(
      'Components that should run another version, already built. The others run what the stack runs now.',
    ),
  dependencyChoices,
  answers,
};

const network = z
  .object({
    mode: z
      .enum(['open', 'listed', 'closed'])
      .describe(
        'open: the internet. listed: only addresses. closed: nothing outside of its own applications and what its stack shares with it.',
      ),
    addresses: z
      .array(
        z.object({
          address: z
            .string()
            .min(1)
            .max(50)
            .describe(
              'An IPv4 address or range, as 198.51.100.7 or 198.51.100.0/24. Never a name: ask the user for the addresses, and do not guess them.',
            ),
          ports: z
            .array(
              z.object({
                port: z.number().int().min(1).max(65535),
                protocol: z.enum(['TCP', 'UDP']),
              }),
            )
            .min(1)
            .max(10),
        }),
      )
      .max(10)
      .optional()
      .describe('Only with listed, which needs at least one.'),
  })
  .optional();

const instanceInput = {
  projectId,
  stackId,
  ...choices,
  clusterId: z
    .uuid()
    .optional()
    .describe('From cluster_list. The cluster of the stack when left out.'),
  expiresAt: z.iso
    .datetime({ offset: true })
    .optional()
    .describe(
      'When it goes away by itself, as an ISO date and time. When left out, after the hours its stack says, else three days from now, or sooner if the limits say so. Send the same one again after an approval.',
    ),
  originKey: z
    .string()
    .min(1)
    .max(255)
    .optional()
    .describe(
      'A key of your own for this piece of work, such as checkout-42. Asked again with it you get the same instance back instead of another one.',
    ),
  network: network.describe(
    'What it reaches, fixed when it is made. Left out it is what the stack says, else open, or closed for a pull request. With data or a key of the original it is always closed. network.means of the plan says what that lets it reach: tell the user.',
  ),
  signIn: z
    .boolean()
    .optional()
    .describe(
      'false gives it addresses anybody can open without signing in, and asks for an approval every time. Only when the USER asked for that in so many words, and where openAddresses of the limits is true. Left out it is what the stack says, else true, and true for one that shares applications with the stack. usedByAnybody of the plan names those: say them to the user before asking for false.',
    ),
};

const cloneInput = {
  projectId,
  stackId,
  name: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .describe('What the new stack is called, once in its project.'),
  toProjectId: z
    .uuid()
    .optional()
    .describe('The project the copy goes to. The same one when left out.'),
  clusterId: z
    .uuid()
    .optional()
    .describe(
      'The cluster the copy runs on. The one of the original when left out.',
    ),
  ...choices,
};

const dataChecked = z
  .boolean()
  .optional()
  .describe(
    'Only after a PERSON looked at the data and told you it is good. Never decide it yourself. It asks for an approval every time.',
  );

const dataKeys = z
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
    .string()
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

const databases = z
  .array(z.object(dataChoice))
  .max(100)
  .optional()
  .describe(
    'Only to see what another choice would be. One left out is copied, except Redis and Valkey, which start empty because they may hold work that waits to be done, the messages of Kafka and NATS for the same reason, the secrets of OpenBao, and the files and SQLite databases of an application of the catalog, where Flui knows what is on its volume, which are not of one moment. Those three a user can only have copied in the dashboard or with --data of the CLI. With any from a backup, all that are left out start empty. Any other volume, such as that of an application built from a repository, cannot be copied and starts empty, and realData.notes says so.',
  );

const SAID_BY_A_PERSON =
  'Messages, secrets and the files of applications of the catalog are only copied when a person asks for them in the dashboard, or with --data of the CLI.';

/** What has to be said by name has no place here: a person says it, elsewhere. */
const databasesConfirmed = z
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

const ownChoice = (command: string, without = LEFT_TO_FLUI) =>
  `Send every one of choices of the plan in databases, as it was shown; without databases ${without}. ${SAID_BY_A_PERSON} Where confirm of a choice in the plan is not null, send that one as empty and tell the user, whose command is ${command}. `;

const realDataConfirmed = {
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

const REAL_DATA =
  'Only when the user asked for real data in so many words, and never to get around an empty database: sample data goes in flui.yaml. The caller needs the right to copy the data of the original, which a key limited to some permissions never has. ';

const STOP =
  'realData.stop says how long the original would be stopped so that its files and its databases are of one moment. Say it to the user and never do it for them: only a person can ask for that, in the dashboard or with --stop-original of the command. ';

const GIVE_VALUES =
  'Never ask the user for the value of a variable in the conversation: leave it empty, and once the copy lists its components call app_variable_request with the applicationId, which has the person type it where you cannot see it. The user can also run the command themselves, which asks for the values: ';

const cloneBody = ({
  toProjectId,
  projectId: _from,
  stackId: _stack,
  ...body
}: {
  projectId: string;
  stackId: string;
  toProjectId?: string;
}) => ({ ...body, ...(toProjectId ? { projectId: toProjectId } : {}) });

const TOOLS: ToolDef[] = [
  defineTool({
    name: 'stack_instance_plan',
    routes: ['POST /projects/:projectId/stacks/:stackId/instances/plan'],
    description:
      'See what a temporary instance of a stack would be, without making it: a copy in a space of its own, without any data of the original and with new passwords, that goes away by itself. Show the user what is copied (creates, where startsWith says what of the original comes along in each and what does not), shared with the original (shares), made anew (generated), left empty (needed), to be confirmed (toConfirm) and refused, and what blocks it. possible false means it cannot be made yet. network.closedBecause says why its network cannot be chosen (data, fork or key); null when it can. Put toConfirm to the user and send what they say as answers. ' +
      GIVE_VALUES +
      'flui stack instance create.',
    scope: MCP_SCOPE.APP_WRITE,
    inputSchema: instanceInput,
    run: ({ projectId: project, stackId: stack, ...body }, ctx) =>
      ctx.api.post(`${stackAt(project, stack)}/instances/plan`, body),
  }),
  defineTool({
    name: 'stack_instance_create',
    routes: ['POST /projects/:projectId/stacks/:stackId/instances'],
    description:
      'Make a temporary instance of a stack, to try a change without touching what is permanent. It starts without data of the original, and no backup is taken of it; the queues, topics and streams of its brokers are made again, empty, when whoever asks may copy data. When it ends, at expiresAt, everything written in it is lost. Call stack_instance_plan first and send the same arguments. It answers at once; follow state with stack_instance_get until it is ready, failed or needs_check. addresses is null while they are not known. Set originKey, so that asking again never makes a second one: created false means it was there already, at the versions it had. ' +
      GIVE_VALUES +
      'flui stack instance create.',
    scope: MCP_SCOPE.APP_WRITE,
    inputSchema: instanceInput,
    run: ({ projectId: project, stackId: stack, ...body }, ctx) =>
      ctx.api.post(`${stackAt(project, stack)}/instances`, body),
  }),
  defineTool({
    name: 'stack_instance_list',
    routes: ['GET /projects/:projectId/stacks/:stackId/instances'],
    description:
      'The temporary instances of a stack, newest first: state, when each goes away, its addresses and what is left of one whose removal is blocked.',
    scope: MCP_SCOPE.APP_READ,
    inputSchema: {
      projectId,
      stackId,
      includeRemoved: z
        .boolean()
        .optional()
        .describe('true also lists those already removed.'),
    },
    run: (args, ctx) =>
      ctx.api.get(
        `${stackAt(args.projectId, args.stackId)}/instances${args.includeRemoved ? '?includeRemoved=true' : ''}`,
      ),
  }),
  defineTool({
    name: 'stack_instance_get',
    routes: ['GET /projects/:projectId/stack-instances/:instanceId'],
    description:
      'One temporary instance: how far it is (attempt), its end, its addresses and its components, each with the applicationId that app_logs, app_status and app_variable_request take. ready means every component runs. failed: read lastError and call stack_instance_retry once the cause is gone. needs_check: a release may have left its data half changed, and a person has to look at it. asleep: nothing of it runs until it is woken, so nothing can be changed or read inside it before stack_instance_wake. realData is not null when real data was copied into it, and notAnonymized says that for some of it no step is declared as anonymizing and checked, so it counts as it is in the original. realData.saved: some is in what was saved, whatever runs now. newBackups, when not empty, are the new backups that stack_instance_retry or stack_instance_update would load into it, each with when it was taken (takenAt): tell the user before either. data.steps are the steps that ran on its data, with the end of what they printed; data.notes says which were left out and why.',
    scope: MCP_SCOPE.APP_READ,
    inputSchema: { projectId, instanceId },
    run: (args, ctx) =>
      ctx.api.get(instanceAt(args.projectId, args.instanceId)),
  }),
  defineTool({
    name: 'stack_instance_update',
    routes: ['PATCH /projects/:projectId/stack-instances/:instanceId'],
    description:
      'Bring components of a temporary instance to other versions, already built. Those not named keep theirs, the data in it stays, and the stack it came from does not change. When newBackups of stack_instance_get is not empty, those are loaded into it. It answers at once; follow it with stack_instance_get.',
    scope: MCP_SCOPE.APP_WRITE,
    inputSchema: {
      projectId,
      instanceId,
      versions,
      dataChecked,
      saveData: z
        .boolean()
        .optional()
        .describe(
          'true saves everything on its volumes first, databases and files, so stack_instance_restore_data can put all of it back. It is stopped meanwhile. Use it when the new version changes the data. data.notKept of stack_instance_get says what is not saved, and data.saveMinutes about how many minutes it is stopped, null before it was first measured: tell the user both.',
        ),
    },
    run: ({ projectId: project, instanceId: id, ...body }, ctx) =>
      ctx.api.patch(instanceAt(project, id), body),
  }),
  defineTool({
    name: 'stack_instance_extend',
    routes: ['PATCH /projects/:projectId/stack-instances/:instanceId'],
    description:
      'Change when a temporary instance goes away, no later than its latestExpiry. An earlier date brings its end forward.',
    scope: MCP_SCOPE.APP_WRITE,
    inputSchema: {
      projectId,
      instanceId,
      expiresAt: z.iso
        .datetime({ offset: true })
        .describe('Its new end, as an ISO date and time.'),
    },
    run: (args, ctx) =>
      ctx.api.patch(instanceAt(args.projectId, args.instanceId), {
        expiresAt: args.expiresAt,
      }),
  }),
  defineTool({
    name: 'stack_instance_retry',
    routes: ['POST /projects/:projectId/stack-instances/:instanceId/retry'],
    description:
      'Try again to prepare a temporary instance that stopped, on the data it has now, or on that of newBackups of stack_instance_get when there are any. Find out why it stopped first: nothing else changes. One in needs_check goes on only with dataChecked. When realData.state is cleared, what was copied of the original was removed, and this does not copy it again: use stack_instance_recreate_with_data.',
    scope: MCP_SCOPE.APP_WRITE,
    inputSchema: { projectId, instanceId, dataChecked },
    run: ({ projectId: project, instanceId: id, ...body }, ctx) =>
      ctx.api.post(`${instanceAt(project, id)}/retry`, body),
  }),
  defineTool({
    name: 'stack_instance_sleep',
    routes: ['POST /projects/:projectId/stack-instances/:instanceId/sleep'],
    description:
      'Put a temporary instance that is ready to sleep: its applications and databases stop and use no CPU or memory, its data and addresses stay, and it still goes away at its end. It wakes when somebody who may open it visits one of its addresses, unless its signIn is false, or with stack_instance_wake. While it sleeps it cannot be updated and its data cannot be made again or restored. asleep.stopped of stack_instance_get says when nothing runs any more.',
    scope: MCP_SCOPE.APP_WRITE,
    inputSchema: { projectId, instanceId },
    run: (args, ctx) =>
      ctx.api.post(`${instanceAt(args.projectId, args.instanceId)}/sleep`),
  }),
  defineTool({
    name: 'stack_instance_wake',
    routes: ['POST /projects/:projectId/stack-instances/:instanceId/wake'],
    description:
      'Start a temporary instance that is asleep again, on the data it had. It answers at once; follow state with stack_instance_get until it is ready. Refused when the cluster has no room for it: it stays asleep with its data, and lastError says why. If it goes from preparing back to asleep, read lastError.',
    scope: MCP_SCOPE.APP_WRITE,
    inputSchema: { projectId, instanceId },
    run: (args, ctx) =>
      ctx.api.post(`${instanceAt(args.projectId, args.instanceId)}/wake`),
  }),
  defineTool({
    name: 'stack_instance_open_addresses',
    routes: [
      'POST /projects/:projectId/stack-instances/:instanceId/address-keys',
    ],
    description:
      'What to send to call the addresses of a temporary instance, which ask who is coming unless its signIn is false: for each one, cookie is the value of the Cookie header to send with every request. It opens that address only and stops at until, eight hours at most, so ask again when it does. Use it to test the instance, and give it to a test run instead of a Flui API key. cookie is null with a reason where you may not enter, or where the address is open to anybody and needs none: then call it without. Refused, for a person to ask instead, when the instance holds data of the original nobody made anonymous; one given before stops opening it once such data comes in. Wake a sleeping instance first, with stack_instance_wake.',
    scope: MCP_SCOPE.APP_WRITE,
    inputSchema: { projectId, instanceId },
    run: (args, ctx) =>
      ctx.api.post(
        `${instanceAt(args.projectId, args.instanceId)}/address-keys`,
      ),
  }),
  defineTool({
    name: 'stack_instance_recreate_data',
    routes: [
      'POST /projects/:projectId/stack-instances/:instanceId/data/recreate',
    ],
    description:
      'Throw away the data of a temporary instance and make it again: empty, then the steps flui.yaml has for new data, sample data included. Everything written in it is lost. The way out of needs_check when nothing in it has to be kept. For the REAL data of the original in its place, use stack_instance_recreate_with_data.',
    scope: MCP_SCOPE.APP_WRITE,
    inputSchema: { projectId, instanceId },
    run: (args, ctx) =>
      ctx.api.post(
        `${instanceAt(args.projectId, args.instanceId)}/data/recreate`,
      ),
  }),
  defineTool({
    name: 'stack_instance_restore_data',
    routes: [
      'POST /projects/:projectId/stack-instances/:instanceId/data/restore',
    ],
    description:
      'Put back all the data of a temporary instance as it was saved before an update with saveData, and the versions that ran then. What was written since is lost, and what data.notKept of stack_instance_get says is not put back: say so to the user first. It is stopped for about data.restoreMinutes minutes. Only when data.savedAt of stack_instance_get is not null.',
    scope: MCP_SCOPE.APP_WRITE,
    inputSchema: { projectId, instanceId },
    run: (args, ctx) =>
      ctx.api.post(
        `${instanceAt(args.projectId, args.instanceId)}/data/restore`,
      ),
  }),
  defineTool({
    name: 'stack_instance_plan_with_data',
    routes: [
      'POST /projects/:projectId/stacks/:stackId/instances/from-production/plan',
    ],
    description:
      'See what a temporary instance with the REAL data of its stack would be, without making it. ' +
      REAL_DATA +
      STOP +
      'realData lists what could be copied and whether it is (choices), the databases that would be copied and the room they need, the steps declared as anonymizing them, each with its check (notAnonymized: those without one), the keys some of the data can only be read with, and why it cannot be copied. In a choice, noBackups says why no backup is listed, which with not_allowed does not mean that there is none, and newBackup whether a new one can be asked for. Show all of it to the user.',
    scope: MCP_SCOPE.APP_WRITE,
    inputSchema: { ...instanceInput, dataKeys, databases },
    run: ({ projectId: project, stackId: stack, ...body }, ctx) =>
      ctx.api.post(
        `${stackAt(project, stack)}/instances/from-production/plan`,
        body,
      ),
  }),
  defineTool({
    name: 'stack_instance_create_with_data',
    routes: [
      'POST /projects/:projectId/stacks/:stackId/instances/from-production',
    ],
    description:
      'Make a temporary instance with the REAL data of its stack in its databases. ' +
      REAL_DATA +
      'Call stack_instance_plan_with_data first and send the same arguments. ' +
      ownChoice('flui stack instance create') +
      'A person approves it every time. Only its databases run until the data is copied, prepared and checked; if any of that fails, what was copied is removed. It never reaches the internet nor what the stack shares. Follow it with stack_instance_get.',
    scope: MCP_SCOPE.APP_WRITE,
    inputSchema: { ...instanceInput, ...realDataConfirmed },
    run: ({ projectId: project, stackId: stack, ...body }, ctx) =>
      ctx.api.post(
        `${stackAt(project, stack)}/instances/from-production`,
        body,
      ),
  }),
  defineTool({
    name: 'stack_instance_plan_real_data',
    routes: [
      'POST /projects/:projectId/stack-instances/:instanceId/recreate-from-production/plan',
    ],
    description:
      'See what copying the REAL data of its stack into a temporary instance that is there already would be. Nothing changes. ' +
      REAL_DATA +
      STOP.trim(),
    scope: MCP_SCOPE.APP_WRITE,
    inputSchema: { projectId, instanceId, dataKeys, databases },
    run: ({ projectId: project, instanceId: id, ...body }, ctx) =>
      ctx.api.post(
        `${instanceAt(project, id)}/recreate-from-production/plan`,
        body,
      ),
  }),
  defineTool({
    name: 'stack_instance_recreate_with_data',
    routes: [
      'POST /projects/:projectId/stack-instances/:instanceId/recreate-from-production',
    ],
    description:
      'Throw away the data of a temporary instance and put the REAL data of its stack in its place, as it is now or from a backup. Also how to have it copied again when realData.state is cleared. Everything written in it is lost, and from then on it never reaches the internet nor what the stack shares. ' +
      REAL_DATA +
      'Call stack_instance_plan_real_data first. ' +
      ownChoice('flui stack instance recreate-data') +
      'A person approves it every time.',
    scope: MCP_SCOPE.APP_WRITE,
    inputSchema: { projectId, instanceId, ...realDataConfirmed },
    run: ({ projectId: project, instanceId: id, ...body }, ctx) =>
      ctx.api.post(`${instanceAt(project, id)}/recreate-from-production`, body),
  }),
  defineTool({
    name: 'stack_instance_removal_preview',
    routes: [
      'GET /projects/:projectId/stack-instances/:instanceId/removal-preview',
    ],
    description:
      'What removing a temporary instance takes away: its applications, databases and data. Show it to the user before stack_instance_delete. volumesKnown false means the data could not be read, never that there is none. lastBackup says whether its databases can be backed up first (possible, or the reason), where that goes, what is NOT kept (notKept) and until when.',
    scope: MCP_SCOPE.APP_READ,
    inputSchema: { projectId, instanceId },
    run: (args, ctx) =>
      ctx.api.get(
        `${instanceAt(args.projectId, args.instanceId)}/removal-preview`,
      ),
  }),
  defineTool({
    name: 'stack_instance_delete',
    routes: ['DELETE /projects/:projectId/stack-instances/:instanceId'],
    description:
      'Remove a temporary instance now, with everything written in it, instead of waiting for its end. The stack it came from does not change. It answers at once; stack_instance_get says removed when everything is gone, and lastBackup there says what its removal waits for: blocked needs the user to choose between trying again and going without.',
    scope: MCP_SCOPE.APP_DESTRUCTIVE,
    inputSchema: {
      projectId,
      instanceId,
      lastBackup: z
        .boolean()
        .optional()
        .describe(
          'Only as the user chose. true backs up its PostgreSQL and MariaDB databases first and removes nothing until they are stored, for 30 days, or tries again one that is blocked: show the user lastBackup of stack_instance_removal_preview before. false goes without, also when one is waited for. A person approves it every time. Left out, it goes without one, and one that waits goes on waiting.',
        ),
    },
    run: ({ projectId: project, instanceId: id, lastBackup }, ctx) =>
      ctx.api.delete(
        instanceAt(project, id),
        ...(lastBackup === undefined ? [] : [{ lastBackup }]),
      ),
  }),
  defineTool({
    name: 'stack_instance_abandon',
    routes: ['POST /projects/:projectId/stack-instances/:instanceId/abandon'],
    description:
      'Give up the removal of a temporary instance, only when its state is removal_blocked. What could not be removed (remains) stays and keeps using the cluster until somebody removes it by hand. Tell the user what stays and where before calling it.',
    scope: MCP_SCOPE.INFRA_WRITE,
    inputSchema: { projectId, instanceId },
    run: (args, ctx) =>
      ctx.api.post(`${instanceAt(args.projectId, args.instanceId)}/abandon`),
  }),
  defineTool({
    name: 'stack_instance_limits_get',
    routes: ['GET /stack-instance-settings'],
    description:
      'How many temporary instances this installation allows, how much each may use and how long it may last, with the default and the range of each limit. The plan of an instance says the limits of its project without this.',
    scope: MCP_SCOPE.INFRA_WRITE,
    inputSchema: {},
    run: (_args, ctx) => ctx.api.get('/stack-instance-settings'),
  }),
  defineTool({
    name: 'stack_instance_limits_set',
    routes: ['PUT /stack-instance-settings'],
    description:
      'Set the limits of temporary instances for the whole installation. It replaces them ALL: read them with stack_instance_limits_get and send every one that has to stay, because one left out goes back to its default. Instances already made keep theirs, except sleepAfterHours.',
    scope: MCP_SCOPE.INFRA_WRITE,
    inputSchema: {
      perStack: z.number().int().optional(),
      perProject: z.number().int().optional(),
      perInstallation: z.number().int().optional(),
      cpuMillicores: z
        .number()
        .int()
        .optional()
        .describe('CPU of one instance, in thousandths of a core.'),
      memoryMi: z.number().int().optional().describe('Of one instance, MiB.'),
      storageMi: z.number().int().optional().describe('Of one instance, MiB.'),
      maxHours: z
        .number()
        .int()
        .optional()
        .describe('The longest life, extensions included.'),
      diskMustHold: z
        .boolean()
        .optional()
        .describe(
          'true makes instances only where Flui can stop their volumes at storageMi.',
        ),
      sleepAfterHours: z
        .number()
        .int()
        .optional()
        .describe(
          'Hours without a visit after which an instance falls asleep by itself, those there are included. Left out, none does.',
        ),
      openAddresses: z
        .boolean()
        .optional()
        .describe(
          'true lets whoever makes an instance ask for one whose addresses anybody can open without a sign-in, unless its project says no. It asks for an approval every time. Left out it is false.',
        ),
    },
    run: (args, ctx) => ctx.api.put('/stack-instance-settings', args),
  }),
  defineTool({
    name: 'stack_instance_defaults_set',
    routes: ['PUT /projects/:projectId/stacks/:stackId/instance-defaults'],
    description:
      'Set what the temporary instances of a stack start from when nobody says otherwise, those of its pull requests included. It replaces ALL of it: read instanceDefaults with stack_get and send what has to stay. The instances there are stay as they are.',
    scope: MCP_SCOPE.APP_WRITE,
    inputSchema: {
      projectId,
      stackId,
      hours: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe('How long one lives. Not above maxHours of the limits.'),
      network: network.describe(
        'What they reach. One with data or a key of the original, or for a pull request from a fork, is closed whatever this says.',
      ),
      signIn: z
        .boolean()
        .optional()
        .describe(
          'false gives them addresses anybody can open without signing in, but for those that share applications with the stack, and asks for an approval every time. Only when the USER asked for that in so many words.',
        ),
    },
    run: ({ projectId: project, stackId: stack, ...body }, ctx) =>
      ctx.api.put(`${stackAt(project, stack)}/instance-defaults`, body),
  }),
  defineTool({
    name: 'stack_clone_plan',
    routes: ['POST /projects/:projectId/stacks/:stackId/clone/plan'],
    description:
      'See what a PERMANENT copy of a stack would be, without making it. For something that does not have to last use stack_instance_plan. Show the user what is copied, shared, made anew, left empty and refused, where it goes, and that nothing separates it from the original when reachesOriginal is true. Put toConfirm to the user and send what they say as answers. ' +
      GIVE_VALUES +
      'flui stack clone.',
    scope: MCP_SCOPE.APP_WRITE,
    inputSchema: cloneInput,
    run: (args, ctx) =>
      ctx.api.post(
        `${stackAt(args.projectId, args.stackId)}/clone/plan`,
        cloneBody(args),
      ),
  }),
  defineTool({
    name: 'stack_clone',
    routes: ['POST /projects/:projectId/stacks/:stackId/clone'],
    description:
      'Make a PERMANENT copy of a stack: a stack of its own that stays and uses the cluster until somebody deletes it, without data, with new passwords, and with automatic releases and scheduled jobs off. Only when the user asked for a copy that lasts. Call stack_clone_plan first and send the same arguments. It asks for an approval every time. It answers at once with the stackId of the copy; follow that one with stack_clone_status.',
    scope: MCP_SCOPE.APP_WRITE,
    inputSchema: cloneInput,
    run: (args, ctx) =>
      ctx.api.post(
        `${stackAt(args.projectId, args.stackId)}/clone`,
        cloneBody(args),
      ),
  }),
  defineTool({
    name: 'stack_clone_plan_with_data',
    routes: [
      'POST /projects/:projectId/stacks/:stackId/clone/from-production/plan',
    ],
    description:
      'See what a PERMANENT copy of a stack with its REAL data would be, without making it. ' +
      REAL_DATA +
      STOP +
      'To try something on real data use stack_instance_plan_with_data: its network is closed and it goes away. Here nothing keeps the copy apart: once it runs it can send email, take payments and call other services with that data. realData lists what could be copied and whether it is (choices), the databases that would be copied and the room they need, the steps declared as anonymizing them, each with its check (notAnonymized: those without one), the keys some of the data can only be read with, and why it cannot be copied. In a choice, noBackups says why no backup is listed, which with not_allowed does not mean that there is none, and newBackup whether a new one can be asked for. Show all of it to the user, notes included.',
    scope: MCP_SCOPE.APP_WRITE,
    inputSchema: { ...cloneInput, dataKeys, databases },
    run: (args, ctx) =>
      ctx.api.post(
        `${stackAt(args.projectId, args.stackId)}/clone/from-production/plan`,
        cloneBody(args),
      ),
  }),
  defineTool({
    name: 'stack_clone_with_data',
    routes: ['POST /projects/:projectId/stacks/:stackId/clone/from-production'],
    description:
      'Make a PERMANENT copy of a stack with its REAL data in its databases. On another cluster than the original it comes from backups only. ' +
      REAL_DATA +
      'Call stack_clone_plan_with_data first and send the same arguments. ' +
      ownChoice('flui stack clone') +
      'A person approves it every time. Only its databases run until the data is copied, prepared and checked; if any of that fails, what was copied is removed. The queues, topics, streams and connectors of its brokers are made again, with every connector stopped and without messages, when whoever asks may copy their data too. Once it runs nothing keeps it apart from the original or from other services. Follow the stackId it answers with stack_clone_status.',
    scope: MCP_SCOPE.APP_WRITE,
    inputSchema: { ...cloneInput, ...realDataConfirmed },
    run: (args, ctx) =>
      ctx.api.post(
        `${stackAt(args.projectId, args.stackId)}/clone/from-production`,
        cloneBody(args),
      ),
  }),
  defineTool({
    name: 'stack_clone_status',
    routes: ['GET /projects/:projectId/stacks/:stackId/cloning'],
    description:
      'How far a permanent copy of a stack is. state making: still going. failed or needs_check: it stopped, and error says why. leaving: it was given up. null: nothing is being made any more, the copy is done. Once one that was given up is gone, it is not found. realData says how far the REAL data of the original is when the copy was asked with it, and steps what prepared it; those of what definitions stay once it is done, and their log says what of a broker the user still has to finish. copiesDataAgain true: that data was removed, so only stack_clone_retry_with_data goes on.',
    scope: MCP_SCOPE.APP_READ,
    inputSchema: {
      projectId: projectId.describe('The project the copy is in.'),
      stackId: copyId,
    },
    run: (args, ctx) =>
      ctx.api.get(`${stackAt(args.projectId, args.stackId)}/cloning`),
  }),
  defineTool({
    name: 'stack_clone_retry',
    routes: ['POST /projects/:projectId/stacks/:stackId/cloning/retry'],
    description:
      'Go on making a permanent copy that stopped, on the data it has now. Find out why it stopped first. One in needs_check goes on only with dataChecked. Refused when copiesDataAgain of stack_clone_status is true: use stack_clone_retry_with_data.',
    scope: MCP_SCOPE.APP_WRITE,
    inputSchema: {
      projectId: projectId.describe('The project the copy is in.'),
      stackId: copyId,
      dataChecked,
    },
    run: (args, ctx) =>
      ctx.api.post(
        `${stackAt(args.projectId, args.stackId)}/cloning/retry`,
        args.dataChecked === undefined ? {} : { dataChecked: args.dataChecked },
      ),
  }),
  defineTool({
    name: 'stack_clone_plan_real_data',
    routes: [
      'POST /projects/:projectId/stacks/:stackId/cloning/retry-from-production/plan',
    ],
    description:
      'See what copying the REAL data of the original again into a permanent copy that stopped would be, only when copiesDataAgain of stack_clone_status is true. Nothing changes. ' +
      REAL_DATA +
      STOP.trim(),
    scope: MCP_SCOPE.APP_WRITE,
    inputSchema: {
      projectId: projectId.describe('The project the copy is in.'),
      stackId: copyId,
      databases: databases.describe(
        'Only to see what another choice would be. One left out is as it was asked before.',
      ),
    },
    run: ({ projectId: project, stackId: copy, ...body }, ctx) =>
      ctx.api.post(
        `${stackAt(project, copy)}/cloning/retry-from-production/plan`,
        body,
      ),
  }),
  defineTool({
    name: 'stack_clone_retry_with_data',
    routes: [
      'POST /projects/:projectId/stacks/:stackId/cloning/retry-from-production',
    ],
    description:
      'Copy the REAL data of the original again into a permanent copy that stopped, only when copiesDataAgain of stack_clone_status is true. ' +
      REAL_DATA +
      'Find out why it stopped, and call stack_clone_plan_real_data, first. ' +
      ownChoice(
        'flui stack clone retry',
        'it is as it was chosen when the copy was asked for, on any cluster',
      ) +
      'A person approves it every time.',
    scope: MCP_SCOPE.APP_WRITE,
    inputSchema: {
      projectId: projectId.describe('The project the copy is in.'),
      stackId: copyId,
      confirm: realDataConfirmed.confirm,
      withoutAnonymization: realDataConfirmed.withoutAnonymization,
      uncheckedBackups: realDataConfirmed.uncheckedBackups,
      databases: databasesConfirmed.describe(
        'What the plan showed and the USER agreed to: every one of its choices, with component, use, from, fresh, artifactId and at as they are there. One that is missing is refused. With none, it is what was chosen when the copy was asked for.',
      ),
    },
    run: ({ projectId: project, stackId: copy, ...body }, ctx) =>
      ctx.api.post(
        `${stackAt(project, copy)}/cloning/retry-from-production`,
        body,
      ),
  }),
  defineTool({
    name: 'stack_clone_abandon',
    routes: ['DELETE /projects/:projectId/stacks/:stackId/cloning'],
    description:
      'Give up a permanent copy that is not finished: every application, database and volume made for it is deleted, with what was written in it since. The original does not change. A finished copy is an ordinary stack and is refused here.',
    scope: MCP_SCOPE.APP_DESTRUCTIVE,
    inputSchema: {
      projectId: projectId.describe('The project the copy is in.'),
      stackId: copyId,
    },
    run: (args, ctx) =>
      ctx.api.delete(`${stackAt(args.projectId, args.stackId)}/cloning`),
  }),
];

/** Copies of a stack, temporary and permanent. What stopped one can be in an application's own words. */
export const STACK_COPY_TOOLS: ToolDef[] = TOOLS.map((tool) => ({
  ...tool,
  forModel: (data: unknown) => untrustedDeep(data, TEXT_MAX),
}));
