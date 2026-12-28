import { z } from 'zod';
import type {
  WorkspaceDto,
  WorkspaceJobDto,
  WorkspaceJobRunDto,
} from '../../workspaces/dto/workspace.dto';
import { MCP_SCOPE } from '../constants/mcp-scopes';
import { enc } from './application-views.util';
import { ToolDef, defineTool } from './mcp-tool.util';
import { untrustedDeep } from './untrusted-text';

const TEXT_MAX = 400;
const RUNS_SHOWN = 20;

const listed = <T>(rows: T[]): T[] => (Array.isArray(rows) ? rows : []);

const runView = (run: WorkspaceJobRunDto) => ({
  job: run.jobName,
  due_at: run.dueAt,
  status: run.status,
  reason: run.reason ?? undefined,
  started_at: run.startedAt ?? undefined,
  finished_at: run.finishedAt ?? undefined,
  exit_code: run.exitCode ?? undefined,
  skipped_before_it: run.skipped || undefined,
});

export const WORKSPACE_TOOLS: ToolDef[] = [
  defineTool({
    name: 'workspace_list',
    routes: ['GET /workspaces'],
    description:
      'The personal Workspaces of the person: places of their own on this installation with files, a terminal and coding agents. Says whether each is on, which projects it is linked to, and when it goes on or off by itself. Reading this turns none on. You cannot open, start, stop or change one: the person does, on the Workspaces page or with `flui workspaces`. It is not an application, so application tools do not apply to it.',
    scope: MCP_SCOPE.APP_READ,
    inputSchema: {},
    run: async (_args, ctx) => {
      const rows = listed(await ctx.api.get<WorkspaceDto[]>('/workspaces'));
      return {
        total: rows.length,
        workspaces: rows.map((w) => ({
          id: w.id,
          name: w.name,
          status: w.status,
          reason: w.reason ?? undefined,
          projects: w.projects,
          size: w.size,
          turns_off_at: w.offAt ?? undefined,
          turns_on_at: w.nextOnAt ?? undefined,
          jobs_paused: w.jobsPaused,
          last_backup_at: w.lastBackupAt ?? undefined,
        })),
      };
    },
    forModel: (data) => untrustedDeep(data, TEXT_MAX),
  }),
  defineTool({
    name: 'workspace_jobs',
    routes: ['GET /workspaces/:id/jobs', 'GET /workspaces/:id/jobs/runs'],
    description:
      'The scheduled jobs of one Workspace and what they did last: when each runs next, in which time zone, and for each time whether it ran, ended well, was missed, or was cut off half way (`uncertain`: check what it did, never assume). The person adds or changes them on the Workspaces page or with `flui workspaces jobs`. For the scheduled jobs of an application use the application tools instead.',
    scope: MCP_SCOPE.APP_READ,
    inputSchema: { workspace_id: z.string().uuid() },
    run: async (args, ctx) => {
      const path = `/workspaces/${enc(args.workspace_id)}/jobs`;
      const [jobs, runs] = await Promise.all([
        ctx.api.get<WorkspaceJobDto[]>(path),
        ctx.api.get<WorkspaceJobRunDto[]>(`${path}/runs`),
      ]);
      return {
        jobs: listed(jobs).map((j) => ({
          id: j.id,
          name: j.name,
          schedule: j.schedule,
          time_zone: j.timezone,
          enabled: j.enabled,
          next_at: j.nextAt ?? undefined,
        })),
        runs: listed(runs).slice(0, RUNS_SHOWN).map(runView),
      };
    },
    forModel: (data) => untrustedDeep(data, TEXT_MAX),
  }),
];
