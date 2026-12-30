import { MCP_SCOPE } from '../constants/mcp-scopes';
import {
  stackAt,
  projectId,
  copyId,
  cloneInput,
  dataChecked,
  GIVE_VALUES,
} from './stack-copy.inputs';
import {
  dataKeys,
  databases,
  databasesConfirmed,
  ownChoice,
  realDataConfirmed,
  REAL_DATA,
  STOP,
} from './stack-real-data.inputs';
import { defineTool, ToolDef } from './mcp-tool.util';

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

/** The permanent ones. */
export const STACK_CLONE_TOOLS: ToolDef[] = [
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
      'To try something on real data use stack_instance_plan_with_data: its network is closed and it goes away. Here nothing keeps the copy apart: once it runs it can send email, take payments and call other services with that data. realData lists what could be copied and whether it is (choices), the databases that would be copied and the room they need, the steps declared as anonymizing them, each with its check (notAnonymized: those without one), the keys some of the data can only be read with, and why it cannot be copied. In a choice, noBackups says why no backup is listed, which with not_allowed does not mean that there is none, and newBackup whether a new one can be asked for. Show all of it to the user, noted included.',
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
