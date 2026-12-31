import { z } from 'zod';
import { MCP_SCOPE } from '../constants/mcp-scopes';
import { McpApiError } from '../services/mcp-api.client';
import { defineTool, ToolDef } from './mcp-tool.util';

const stacksOf = (projectId: string) =>
  `/projects/${encodeURIComponent(projectId)}/stacks`;
const stackOf = (projectId: string, stackId: string) =>
  `${stacksOf(projectId)}/${encodeURIComponent(stackId)}`;

/** An import goes on after the call that asked for it gave up waiting. */
function outlived(error: unknown): unknown {
  if (!(error instanceof McpApiError) || !error.transport) return error;
  const sent =
    error.code !== 'MCP_NO_FORWARDED_CREDENTIAL' &&
    !error.transport.includes('ECONNREFUSED');
  if (!sent) return error;
  return new Error(
    'Flui did not answer in time, and that does not mean the import failed: it may still be running, and it goes on by itself. Do not import it again now. In a few minutes call stack_import with the same file and planOnly true: what is there says exists, and what is left says create or finish. Import the file again only if something is left; while an import is running in the project a second one is refused.',
  );
}

const projectId = z.uuid().describe('Project id, from project_list.');
const savedStackId = z
  .uuid()
  .describe(
    'Id of a saved stack, from stack_list. One listed with saved false has none: create it with stack_create first.',
  );
const components = z
  .array(
    z.object({
      applicationId: z.uuid().describe('From app_list or stack_list.'),
      name: z
        .string()
        .optional()
        .describe(
          'What the stack calls it: lowercase letters, numbers and dashes, once per stack.',
        ),
    }),
  )
  .min(1);
const sharedDependencies = z
  .array(
    z.object({
      name: z.string().describe('What the stack calls it.'),
      applicationId: z
        .uuid()
        .optional()
        .describe('The application it is. Give this or address.'),
      address: z
        .string()
        .optional()
        .describe(
          'Its host or URL when it is not an application here. Never with a user, a password or a query.',
        ),
      onCopy: z
        .enum(['share', 'ask'])
        .optional()
        .describe(
          'share (default): a copy of the stack uses the same one. ask: whoever makes the copy says what to use.',
        ),
    }),
  )
  .optional();

/** One tool per route of the stacks API; the routes decide what waits for a person. */
export const STACK_TOOLS: ToolDef[] = [
  defineTool({
    name: 'stack_list',
    routes: ['GET /projects/:projectId/stacks'],
    description:
      'List the stacks of a project: applications grouped to be seen and handled as one. An application or a catalog install nobody grouped is listed too, with saved false. partial true means the stack holds applications you may not read.',
    scope: MCP_SCOPE.APP_READ,
    inputSchema: { projectId },
    run: (args, ctx) => ctx.api.get(stacksOf(args.projectId)),
  }),
  defineTool({
    name: 'stack_get',
    routes: ['GET /projects/:projectId/stacks/:stackId'],
    description:
      'One stack: its components, what it shares with other applications, and notices about what needs a look, such as an application it uses and does not mention.',
    scope: MCP_SCOPE.APP_READ,
    inputSchema: {
      projectId,
      stackId: z
        .string()
        .regex(/^((install|app):)?[0-9a-fA-F-]{36}$/)
        .describe('The id from stack_list, install: and app: ones included.'),
    },
    run: (args, ctx) => ctx.api.get(stackOf(args.projectId, args.stackId)),
  }),
  defineTool({
    name: 'stack_suggest',
    routes: ['GET /projects/:projectId/stacks/suggestions'],
    description:
      'What could go in a stack with an application, and why: attached services, catalog dependencies and variables that name another application. It gives the names of variables, never their values, and groups nothing. Show it to the user before calling stack_create.',
    scope: MCP_SCOPE.APP_READ,
    inputSchema: {
      projectId,
      applicationId: z.uuid().describe('The application to start from.'),
    },
    run: (args, ctx) =>
      ctx.api.get(
        `${stacksOf(args.projectId)}/suggestions?applicationId=${encodeURIComponent(args.applicationId)}`,
      ),
  }),
  defineTool({
    name: 'stack_create',
    routes: ['POST /projects/:projectId/stacks'],
    description:
      'Group existing applications of one project and one cluster into a stack. Nothing restarts or changes. One application of a catalog install brings the whole install. sharedDependencies names what the stack uses and does not own.',
    scope: MCP_SCOPE.APP_WRITE,
    inputSchema: {
      projectId,
      name: z.string().min(1).max(100),
      components,
      sharedDependencies,
    },
    run: ({ projectId: project, ...body }, ctx) =>
      ctx.api.post(stacksOf(project), body),
  }),
  defineTool({
    name: 'stack_set_components',
    routes: ['PUT /projects/:projectId/stacks/:stackId/components'],
    description:
      'Replace the whole list of components of a stack: read it with stack_get and send every one that has to stay. One left out leaves the stack and keeps running; the files Flui added to its repository for previews are then taken out, or a pull request is opened to do it. sharedDependencies is replaced too when given, and left as it is when omitted.',
    scope: MCP_SCOPE.APP_WRITE,
    inputSchema: {
      projectId,
      stackId: savedStackId,
      components,
      sharedDependencies,
    },
    run: ({ projectId: project, stackId, ...body }, ctx) =>
      ctx.api.put(`${stackOf(project, stackId)}/components`, body),
  }),
  defineTool({
    name: 'stack_rename',
    routes: ['PATCH /projects/:projectId/stacks/:stackId'],
    description: 'Rename a stack. Its applications keep their names.',
    scope: MCP_SCOPE.APP_WRITE,
    inputSchema: {
      projectId,
      stackId: savedStackId,
      name: z.string().min(1).max(100),
    },
    run: (args, ctx) =>
      ctx.api.patch(stackOf(args.projectId, args.stackId), { name: args.name }),
  }),
  defineTool({
    name: 'stack_dissolve',
    routes: ['DELETE /projects/:projectId/stacks/:stackId'],
    description:
      'Remove the group and nothing else: every application of the stack keeps running, with its data. Files Flui added to their repositories for previews are taken out, or a pull request is opened to do it. This does not delete applications; app_delete does, one at a time. A stack with temporary instances is refused and the refusal names them: only if the user says those may go too, with the data inside them, send all their ids in removeInstances.',
    scope: MCP_SCOPE.APP_WRITE,
    inputSchema: {
      projectId,
      stackId: savedStackId,
      removeInstances: z
        .array(z.uuid())
        .optional()
        .describe(
          'Temporary instances of the stack to remove as well, with their data: all of them, from stack_instance_list. It asks for an approval every time.',
        ),
    },
    run: async ({ projectId: project, stackId, removeInstances }, ctx) => {
      await ctx.api.delete(
        stackOf(project, stackId),
        ...(removeInstances?.length ? [{ removeInstances }] : []),
      );
      return {
        dissolved: true,
        stackId,
        ...(removeInstances?.length
          ? { removingInstances: removeInstances }
          : {}),
        note: 'Its applications keep running, with their data.',
      };
    },
  }),
  defineTool({
    name: 'stack_export',
    routes: ['GET /projects/:projectId/stacks/:stackId/export'],
    description:
      'A stack as a file (kind: Stack) that can be kept in a repository and imported elsewhere: which repository, branch and flui.yaml or which catalog app each component comes from, never a copy of its configuration. Variables to fill in are listed by name; no value is in it. Show the notes to the user: they say what the file leaves out.',
    scope: MCP_SCOPE.APP_READ,
    inputSchema: {
      projectId,
      stackId: z
        .string()
        .regex(/^((install|app):)?[0-9a-fA-F-]{36}$/)
        .describe('The id from stack_list, install: and app: ones included.'),
    },
    run: (args, ctx) =>
      ctx.api.get(`${stackOf(args.projectId, args.stackId)}/export`),
  }),
  defineTool({
    name: 'stack_import',
    routes: ['POST /projects/:projectId/stacks/import'],
    description:
      'Create the applications of a kind: Stack file in a project. Call it with planOnly true first and show the plan: what would be created, what is there already and what is blocked. Then call it without planOnly. Nothing is created while something is blocked. If a component fails the others go on; importing the same file again creates only what is missing. Never ask the user for the value of a variable: an application from a repository is created and waits for it, and for one from the catalog the user runs flui stack import, which asks for it.',
    scope: MCP_SCOPE.APP_WRITE,
    inputSchema: {
      projectId,
      clusterId: z
        .uuid()
        .describe('The cluster its applications run on, from cluster_list.'),
      manifest: z.string().min(1).describe('The text of the file.'),
      planOnly: z
        .boolean()
        .optional()
        .describe('true changes nothing and answers with the plan.'),
      sharedDependencies: z
        .record(z.string(), z.uuid())
        .optional()
        .describe(
          'Which application each shared dependency is, by its name in the file, when the plan asks.',
        ),
    },
    run: ({ projectId: project, ...body }, ctx) =>
      ctx.api.post(`${stacksOf(project)}/import`, body).catch((error) => {
        throw body.planOnly ? error : outlived(error);
      }),
  }),
];
