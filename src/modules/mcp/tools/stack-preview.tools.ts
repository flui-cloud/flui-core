import { z } from 'zod';
import { MCP_SCOPE } from '../constants/mcp-scopes';
import { defineTool, ToolDef } from './mcp-tool.util';
import { untrustedDeep } from './untrusted-text';

/** A whole workflow file fits: the user is shown what goes into their repository. */
const FILE_MAX = 16_000;
const TEXT_MAX = 2000;
const previewsAt = (projectId: string, stackId: string) =>
  `/projects/${encodeURIComponent(projectId)}/stacks/${encodeURIComponent(stackId)}/previews`;

const at = {
  projectId: z.uuid().describe('Project id, from project_list.'),
  stackId: z
    .uuid()
    .describe(
      'Id of a saved stack, from stack_list: one listed with saved true.',
    ),
};
const components = z.array(z.string().min(1).max(255)).max(50);

const delivery = z.enum(['push', 'pull-request']).optional();

const forks = {
  ...at,
  clusterId: z
    .uuid()
    .describe(
      'From cluster_list, chosen by the user: the only cluster their code runs on. Not the one of the stack, nor the one Flui runs on.',
    ),
  delivery: delivery.describe(
    'push commits the workflow for forks to the default branch. pull-request proposes it, and no fork is built until somebody merges it.',
  ),
};

const settings = {
  ...at,
  create: z
    .boolean()
    .optional()
    .describe('Make an instance when a pull request is opened.'),
  update: z
    .boolean()
    .optional()
    .describe('Bring the instance to every new commit.'),
  remove: z
    .boolean()
    .optional()
    .describe(
      'Remove the instance, with its data, when the pull request is closed or merged.',
    ),
  recreate: z
    .boolean()
    .optional()
    .describe('Make it again when the pull request is reopened.'),
  comment: z
    .boolean()
    .optional()
    .describe(
      'Keep one comment on each pull request with its state and addresses. Whoever can read the repository can read it.',
    ),
  hours: z
    .number()
    .int()
    .min(1)
    .max(8760)
    .optional()
    .describe('How long each instance lasts, in hours.'),
  removeAfterHours: z
    .number()
    .int()
    .min(0)
    .max(8760)
    .optional()
    .describe(
      'With remove: how many hours after the pull request is closed the instance is removed. 0 is at once; left out, the wait there is stays. It never makes one last longer.',
    ),
  lastBackup: z
    .boolean()
    .optional()
    .describe(
      'Back up the PostgreSQL and MariaDB databases of an instance before Flui removes it by itself, for 30 days. One that cannot be backed up stays, and keeps its place, until somebody chooses. Left out, what is set stays.',
    ),
  clusterId: z
    .uuid()
    .optional()
    .describe('From cluster_list. The cluster of the stack when left out.'),
  onForcePush: z
    .enum(['keep', 'recreate'])
    .optional()
    .describe(
      'What becomes of the data in an instance when the history of its pull request is rewritten. keep, or left out: it stays. recreate: it is thrown away and made again, which asks for an approval every time. Data of the original always stays.',
    ),
  setUp: components
    .optional()
    .describe(
      'Components, by name, whose repository gets the workflow that builds previews and its secrets.',
    ),
  takeAway: components
    .optional()
    .describe('Components whose workflow and secrets are taken out.'),
  delivery: delivery.describe(
    'push commits the workflow to the default branch. pull-request proposes it, and nothing is built until somebody merges it.',
  ),
};

const TOOLS: ToolDef[] = [
  defineTool({
    name: 'stack_preview_get',
    routes: ['GET /projects/:projectId/stacks/:stackId/previews'],
    description:
      'What Flui does by itself for the pull requests of a stack, and how far it is with each one. problem says what keeps it from doing it. A component with workflow missing has to be set up first. State of a pull request: watched is all done, building, waiting looks again by itself, stopped needs another commit or stack_preview_request, not_followed means previews are no longer set up in its repository. note says why; goesAwayAt is when its instance is removed by itself, with its data: earlier than the end of the instance once the pull request is closed and the settings say so. instanceId is for stack_instance_get.',
    scope: MCP_SCOPE.APP_READ,
    inputSchema: at,
    run: ({ projectId, stackId }, ctx) =>
      ctx.api.get(previewsAt(projectId, stackId)),
  }),
  defineTool({
    name: 'stack_preview_plan',
    routes: ['POST /projects/:projectId/stacks/:stackId/previews/plan'],
    description:
      'See what saving preview settings would do, without saving them. Show the user the files and secrets added to or taken out of each repository (adds, takesAway), the variables whoever opens a pull request will be able to read (copiedAsIs), those the instances go without (toConfirm, needed), what blocks it, what else to know (noted, each with a code), and removesNow, the instances saving it would remove: backedUp says whether the PostgreSQL and MariaDB databases of each are backed up first (null when the user may not read that instance), notBackedUpBecause why not and whether it then stays until somebody chooses, and everything else in it is lost. Null means GitHub did not say which.',
    scope: MCP_SCOPE.APP_WRITE,
    inputSchema: settings,
    run: ({ projectId, stackId, ...body }, ctx) =>
      ctx.api.post(`${previewsAt(projectId, stackId)}/plan`, body),
  }),
  defineTool({
    name: 'stack_preview_set',
    routes: ['PUT /projects/:projectId/stacks/:stackId/previews'],
    description:
      'Set what Flui does by itself for the pull requests of a stack. It replaces ALL the settings: read them with stack_preview_get and send every one that has to stay, because a switch left out is off. Call stack_preview_plan first, show it to the user, and send the same arguments. What is on is done in the name of the user, so turning something on asks for an approval every time. Instances of pull requests closed already can be removed as soon as it is saved, with their data, when remove is turned on and also when lastBackup is turned off: removesNow of the plan says which, and which are backed up first, so tell the user before asking. The others stay until they end. changed gives the pull requests that propose a workflow, to be merged by a person.',
    scope: MCP_SCOPE.APP_WRITE,
    inputSchema: {
      ...settings,
      removes: z
        .array(
          z.object({
            repository: z.string().min(1).max(255),
            number: z.number().int().min(1),
          }),
        )
        .max(500)
        .optional()
        .describe(
          'The pull requests of removesNow the user was shown, an empty list when it was empty. Nothing is saved when others would go too: plan again then. Left out only when removesNow was null.',
        ),
    },
    run: ({ projectId, stackId, ...body }, ctx) =>
      ctx.api.put(previewsAt(projectId, stackId), body),
  }),
  defineTool({
    name: 'stack_preview_request',
    routes: [
      'POST /projects/:projectId/stacks/:stackId/previews/pull-requests',
    ],
    description:
      'Ask for the temporary instance of one pull request at its last commit, whatever the settings are: a new one, the one there is brought to that commit, one that was removed, or another try of one that stopped. Previews have to be set up for the component first. It answers at once; follow it with stack_preview_get. Pull requests from forks are refused unless an administrator allowed them for this stack: forks in stack_preview_get says so.',
    scope: MCP_SCOPE.APP_WRITE,
    inputSchema: {
      ...at,
      number: z
        .number()
        .int()
        .min(1)
        .max(999_999_999)
        .describe('The number of the pull request.'),
      repository: z
        .string()
        .min(1)
        .max(255)
        .optional()
        .describe(
          'Like acme/shop. Needed when previews are set up in more than one repository.',
        ),
    },
    run: ({ projectId, stackId, ...body }, ctx) =>
      ctx.api.post(`${previewsAt(projectId, stackId)}/pull-requests`, body),
  }),
  defineTool({
    name: 'stack_preview_forks_plan',
    routes: ['POST /projects/:projectId/stacks/:stackId/previews/forks/plan'],
    description:
      'See what it would mean to run pull requests from forks of a stack on one cluster, without changing anything. Show the user every line of doesNotProtect and found, then what Flui sees to (protects), the file added to each repository (adds) and what blocks it. Do not call the cluster safe or suggest it: say what was found and let the user decide. Only an administrator of the installation can, signed in to Flui: a key with limits is refused, so then say so and stop.',
    scope: MCP_SCOPE.INFRA_WRITE,
    inputSchema: forks,
    run: ({ projectId, stackId, ...body }, ctx) =>
      ctx.api.post(`${previewsAt(projectId, stackId)}/forks/plan`, body),
  }),
  defineTool({
    name: 'stack_preview_forks_allow',
    routes: ['PUT /projects/:projectId/stacks/:stackId/previews/forks'],
    description:
      'Let pull requests from forks of a stack run on one cluster: code written by anybody who can open a pull request, in the name of the user. Never propose it by yourself, and call stack_preview_forks_plan first with the same arguments. It asks for an approval every time. Only an administrator of the installation can, signed in to Flui: a key with limits is refused, so then say so and stop.',
    scope: MCP_SCOPE.INFRA_WRITE,
    inputSchema: forks,
    run: ({ projectId, stackId, ...body }, ctx) =>
      ctx.api.put(`${previewsAt(projectId, stackId)}/forks`, body),
  }),
  defineTool({
    name: 'stack_preview_forks_stop',
    routes: ['DELETE /projects/:projectId/stacks/:stackId/previews/forks'],
    description:
      'Stop building and running pull requests from forks of a stack, at once, and take their workflow out of the repositories. The instances there are now stay until their time is up, or until their pull request is closed if the previews of the stack remove them then; stack_instance_delete removes one. Only an administrator can allow forks again.',
    scope: MCP_SCOPE.APP_WRITE,
    inputSchema: { ...at, delivery: forks.delivery },
    run: ({ projectId, stackId, delivery: how }, ctx) =>
      ctx.api.delete(
        `${previewsAt(projectId, stackId)}/forks${how ? `?delivery=${how}` : ''}`,
      ),
  }),
];

/** `noted` holds the words of `notes` too. */
function notedOnce(data: unknown): unknown {
  if (!data || typeof data !== 'object' || !('noted' in data)) return data;
  return { ...data, notes: undefined };
}

/** Instances of pull requests. What stopped one can be in the words of a build. */
export const STACK_PREVIEW_TOOLS: ToolDef[] = TOOLS.map((tool) => ({
  ...tool,
  forModel: (data: unknown) =>
    untrustedDeep(notedOnce(data), TEXT_MAX, { workflowYaml: FILE_MAX }),
}));
