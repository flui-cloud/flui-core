import chalk from 'chalk';
import { Errors } from '@oclif/core';
import { ApiClient } from './api-client';
import { ConfigStorage } from './config-storage';
import { tableOf, when } from './alert-history';

export interface AgentRequestView {
  id: string;
  status: string;
  open: boolean;
  action: string;
  sentence: string;
  consequence?: string | null;
  parameters: { name: string; value: string }[];
  risks?: { code: string; message: string; level: 'risk' | 'note' }[];
  destination?: {
    project: string;
    cluster: string;
    sameAsOriginal: boolean | null;
  };
  target?: {
    type: string;
    id: string;
    name?: string;
    clusterName?: string;
    projectName?: string;
  };
  requester?: { keyId?: string; keyName?: string };
  operationKey?: string | null;
  expiresAt?: string | null;
  decidedAt?: string | null;
  createdAt: string;
  command?: {
    id: string;
    status: string;
    finished: boolean;
    message?: string;
    startedAt?: string;
    finishedAt?: string;
  };
}

export interface AgentPermissionView {
  id: string;
  sentence: string;
  limits?: Record<string, number> | null;
  expiresAt?: string | null;
  lastUsedAt?: string | null;
  revokedAt?: string | null;
  createdAt: string;
}

export const AGENT_REQUESTS = '/agent/proposals';
export const AGENT_PERMISSIONS = '/agent/concessions';

const refused = (error: unknown): never => {
  throw new Errors.CLIError((error as Error).message, { exit: 1 });
};

export interface AgentRequestsApi {
  get<T>(path: string): Promise<T>;
  post<T>(path: string, body?: unknown): Promise<T>;
  patch<T>(path: string, body: unknown): Promise<T>;
  put<T>(path: string, body: unknown): Promise<T>;
  delete<T>(path: string, body?: unknown): Promise<T>;
}

/** The API's refusal printed as the sentence it is, not as a stack. */
export function agentRequestsApi(): AgentRequestsApi {
  const config = new ConfigStorage();
  const client = new ApiClient({
    baseUrl: config.getApiUrlOrThrow(),
    apiKey: config.getApiKeyOrThrow(),
  });
  return {
    get: <T>(path: string) => client.get<T>(path).catch(refused),
    post: <T>(path: string, body?: unknown) =>
      client.post<T>(path, body ?? {}).catch(refused),
    patch: <T>(path: string, body: unknown) =>
      client.patch<T>(path, body).catch(refused),
    put: <T>(path: string, body: unknown) =>
      client.put<T>(path, body).catch(refused),
    delete: <T>(path: string, body?: unknown) =>
      client.delete<T>(path, body ? { data: body } : undefined).catch(refused),
  };
}

export type RequestStage =
  | 'waiting for an answer'
  | 'expired'
  | 'denied'
  | 'allowed'
  | 'running'
  | 'checking'
  | 'done'
  | 'failed'
  | 'not started'
  | 'needs a check';

const COMMAND_STAGE: Record<string, RequestStage> = {
  AUTHORIZED: 'allowed',
  RUNNING: 'running',
  OBSERVING: 'checking',
  SUCCEEDED: 'done',
  FAILED: 'failed',
  BLOCKED: 'not started',
  UNCERTAIN: 'needs a check',
};

/** Where a request stands, from the answer and from what was done about it. */
export function stageOf(r: AgentRequestView): RequestStage {
  if (r.command) return COMMAND_STAGE[r.command.status] ?? 'running';
  if (r.status === 'DENIED') return 'denied';
  if (r.status === 'PENDING') {
    return r.open ? 'waiting for an answer' : 'expired';
  }
  return r.status === 'EXPIRED' ? 'expired' : 'allowed';
}

/** Nothing about it will change unless a person does something. */
export function isOver(r: AgentRequestView): boolean {
  if (r.command) return r.command.finished || r.command.status === 'UNCERTAIN';
  return !r.open && stageOf(r) !== 'allowed';
}

const COLOUR: Partial<Record<RequestStage, (text: string) => string>> = {
  'waiting for an answer': chalk.yellow,
  'needs a check': chalk.yellow,
  done: chalk.green,
  failed: chalk.red,
  'not started': chalk.red,
  denied: chalk.red,
};

export const paintStage = (stage: RequestStage): string =>
  (COLOUR[stage] ?? ((text: string) => text))(stage);

export function requestTable(requests: AgentRequestView[]): string {
  return tableOf(
    ['ID', 'ASKED (UTC)', 'STATUS', 'AGENT', 'REQUEST'],
    requests.map((r) => [
      r.id,
      when(r.createdAt),
      stageOf(r),
      r.requester?.keyName ?? '-',
      r.sentence,
    ]),
  );
}

export function requestLines(r: AgentRequestView): string[] {
  const place = [r.target?.projectName, r.target?.clusterName]
    .filter(Boolean)
    .join(' on ');
  const target = r.target
    ? `${r.target.type} ${r.target.name ?? r.target.id}${place ? ` (${place})` : ''}`
    : null;
  const to = r.destination;
  const away =
    to?.sameAsOriginal === false ? ', not where the original is' : '';
  const rows: [string, string | null | undefined][] = [
    ['Status', stageOf(r)],
    ['Outcome', r.command?.message],
    ['Target', target],
    ['Goes to', to && `${to.project} on ${to.cluster}${away}`],
    ...(r.risks ?? []).map((line): [string, string] => [
      line.level === 'risk' ? 'Risk' : 'Note',
      line.message,
    ]),
    ...r.parameters.map((p): [string, string] => [p.name, p.value]),
    ['If allowed', r.consequence],
    ['Asked by', r.requester?.keyName],
    ['Asked', `${when(r.createdAt)} UTC`],
    ['Answered', r.decidedAt ? `${when(r.decidedAt)} UTC` : null],
    ['Started', r.command?.startedAt && `${when(r.command.startedAt)} UTC`],
    ['Finished', r.command?.finishedAt && `${when(r.command.finishedAt)} UTC`],
    ['Operation key', r.operationKey],
  ];
  const shown = rows.filter((row): row is [string, string] => !!row[1]);
  const width = Math.max(...shown.map(([label]) => label.length));
  return [
    r.sentence,
    '',
    ...shown.map(([label, value]) => `${label.padEnd(width)}  ${value}`),
  ];
}

/** Reads until the request is over. It only reads: nothing is sent again. */
export async function followRequest(
  api: Pick<AgentRequestsApi, 'get'>,
  id: string,
  opts: {
    timeoutMs: number;
    intervalMs?: number;
    onChange?: (r: AgentRequestView) => void;
  },
): Promise<AgentRequestView> {
  const deadline = Date.now() + opts.timeoutMs;
  let last = '';
  for (;;) {
    const request = await api.get<AgentRequestView>(`${AGENT_REQUESTS}/${id}`);
    const stage = stageOf(request);
    if (stage !== last) opts.onChange?.(request);
    last = stage;
    if (isOver(request) || Date.now() >= deadline) return request;
    await new Promise((r) => setTimeout(r, opts.intervalMs ?? 3000));
  }
}

export function permissionTable(permissions: AgentPermissionView[]): string {
  return tableOf(
    ['ID', 'SINCE (UTC)', 'ENDS (UTC)', 'LAST USED (UTC)', 'ALLOWED'],
    permissions.map((p) => {
      const limits = Object.entries(p.limits ?? {})
        .map(([name, value]) => `${name} up to ${value}`)
        .join(', ');
      return [
        p.id,
        when(p.createdAt),
        p.expiresAt ? when(p.expiresAt) : 'never',
        when(p.lastUsedAt),
        limits ? `${p.sentence} (${limits})` : p.sentence,
      ];
    }),
  );
}
