import { Flags } from '@oclif/core';
import chalk from 'chalk';
import { tableOf, when } from './alert-history';
import { agentRequestsApi } from './agent-requests';
import { ProjectClient } from './project-client';
import { resolveAppOnAnyCluster } from './resolve-app';

interface Named {
  id: string;
  name: string;
}

export interface OperatorView {
  id: string;
  name: string;
  applications: Named[];
  projects: Named[];
  watches: string[];
  actions: string[];
  limits: {
    runsPerDay: number;
    tokensPerDay: number;
    triesPerProblem: number;
    pauseMinutes: number;
  };
  today: { runs: number; tokens: number };
  working: boolean;
  suspendedReason?: string | null;
}

export interface OperatorRunView {
  id: string;
  operatorName: string;
  application: Named;
  trigger: { kind: string; title: string };
  status: string;
  reason?: string | null;
  looked: Array<{ label: string; ok: boolean }>;
  conclusion?: {
    headline: string;
    cause?: string | null;
    advice?: string | null;
  } | null;
  request?: {
    id: string;
    status: string;
    open: boolean;
    sentence: string;
    command?: { status: string; message?: string };
  };
  createdAt: string;
}

const SUSPENDED: Record<string, string> = {
  person: 'suspended',
  owner_blocked: 'suspended, your account was blocked',
  key_revoked: 'suspended, its key was revoked',
};

const REASON: Record<string, string> = {
  over: 'the problem was over',
  gave_up: 'it came back after every try',
  refused_before: 'you said no to a change for it',
  budget: 'its AI budget for the day is used',
  daily_runs: 'its runs for the day are used',
  waited_too_long: 'it waited too long',
  no_access: 'it may not reach the application',
  suspended: 'the Operator was suspended',
  interrupted: 'it was interrupted',
  no_model: 'it has no AI model',
  no_answer: 'the AI model gave no conclusion',
};

const REQUEST: Record<string, string> = {
  DENIED: 'you said no',
  EXPIRED: 'nobody answered in time',
  SUCCEEDED: chalk.green('done, checked'),
  FAILED: chalk.red('it did not work'),
  BLOCKED: chalk.yellow('allowed, never started'),
  UNCERTAIN: chalk.yellow('nobody can tell, check it'),
  AUTHORIZED: 'allowed, starting',
  RUNNING: 'under way',
  OBSERVING: 'under way',
};

export function stateOf(operator: OperatorView): string {
  if (operator.suspendedReason) {
    return chalk.yellow(SUSPENDED[operator.suspendedReason] ?? 'suspended');
  }
  return operator.working ? chalk.cyan('working') : chalk.green('on watch');
}

export function operatorsTable(operators: OperatorView[]): string {
  return tableOf(
    ['ID', 'NAME', 'LOOKS AFTER', 'MAY ASK FOR', 'TODAY', 'STATE'],
    operators.map((o) => [
      o.id,
      o.name,
      [
        ...o.applications.map((a) => a.name),
        ...o.projects.map((p) => `${p.name} (project)`),
      ].join(', ') || '-',
      o.actions.join(', ') || 'nothing',
      `${o.today.runs}/${o.limits.runsPerDay} runs`,
      stateOf(o),
    ]),
  );
}

/** What became of a run, in the words Flui checked rather than the ones the Operator chose. */
export function outcomeOf(run: OperatorRunView): string {
  const { request } = run;
  if (request) {
    if (request.open) return chalk.yellow('needs your answer');
    const state = request.command?.status ?? request.status;
    return REQUEST[state] ?? state.toLowerCase();
  }
  const reason = run.reason ? REASON[run.reason] : undefined;
  return reason ? `${run.status}: ${reason}` : run.status;
}

export function runsTable(runs: OperatorRunView[]): string {
  return tableOf(
    ['ID', 'WHEN (UTC)', 'OPERATOR', 'APPLICATION', 'PROBLEM', 'RESULT'],
    runs.map((r) => [
      r.id,
      when(r.createdAt),
      r.operatorName,
      r.application.name,
      r.conclusion?.headline ?? r.trigger.title,
      outcomeOf(r),
    ]),
  );
}

export function runLines(run: OperatorRunView): string {
  const read = run.looked.map((l) =>
    l.ok ? l.label : `${l.label} (not readable)`,
  );
  const lines: Array<[string, string | null | undefined]> = [
    ['Application', run.application.name],
    ['Problem', run.trigger.title],
    ['Looked at', read.join(', ') || 'nothing yet'],
    ['It thinks', run.conclusion?.headline],
    ['Because', run.conclusion?.cause],
    ['Advice', run.conclusion?.advice],
    ['Asked for', run.request?.sentence],
    ['Result', outcomeOf(run)],
    ['', run.request?.command?.message],
  ];
  const shown = lines
    .filter(([, value]) => value)
    .map(([label, value]) => `${label.padEnd(12)} ${value}`);
  if (run.request?.open) {
    shown.push('', `Answer it with: flui agent request ${run.request.id}`);
  }
  return shown.join('\n');
}

export const operatorFlags = {
  app: Flags.string({
    description: 'An application it looks after, by name or ID. Repeat it',
    multiple: true,
  }),
  project: Flags.string({
    description: 'A project whose applications it looks after. Repeat it',
    multiple: true,
  }),
  on: Flags.string({
    description:
      'What makes it start by itself. Without it, only when you ask. Repeat it',
    options: ['crash', 'alert'],
    multiple: true,
  }),
  may: Flags.string({
    description:
      'A change it may ask you for. Without it, it looks and changes nothing. Repeat it',
    options: ['restart', 'start', 'copies', 'rollback', 'memory'],
    multiple: true,
  }),
  notes: Flags.string({
    description: 'What matters to you about these applications',
  }),
  model: Flags.string({ description: 'The AI model it uses' }),
  connection: Flags.string({
    description: 'The ID of the AI connection it uses. Left out: the usual one',
  }),
  'runs-per-day': Flags.integer({ description: 'Most runs in 24 hours' }),
  'tokens-per-day': Flags.integer({
    description: 'Most AI tokens in 24 hours',
  }),
  tries: Flags.integer({
    description: 'Looks at the same problem in 24 hours before it stops',
  }),
  pause: Flags.integer({
    description: 'Minutes it leaves an application alone after a look',
  }),
};

export interface OperatorFlagValues {
  app?: string[];
  project?: string[];
  on?: string[];
  may?: string[];
  notes?: string;
  model?: string;
  connection?: string;
  'runs-per-day'?: number;
  'tokens-per-day'?: number;
  tries?: number;
  pause?: number;
}

/** Only what was passed: what is left out keeps its value, or gets the usual one. */
export async function operatorBody(
  flags: OperatorFlagValues,
  find = {
    app: async (name: string) => (await resolveAppOnAnyCluster(name)).id,
    project: (name: string) => ProjectClient.fromConfig().resolveId(name),
  },
): Promise<Record<string, unknown>> {
  const each = async (
    names: string[] | undefined,
    to: (name: string) => Promise<string>,
  ) => (names ? Promise.all(names.map(to)) : undefined);
  const limits = defined({
    runsPerDay: flags['runs-per-day'],
    tokensPerDay: flags['tokens-per-day'],
    triesPerProblem: flags.tries,
    pauseMinutes: flags.pause,
  });
  return defined({
    applicationIds: await each(flags.app, find.app),
    projectIds: await each(flags.project, find.project),
    watches: flags.on,
    actions: flags.may,
    instructions: flags.notes,
    model: flags.model,
    connectionId: flags.connection,
    limits: Object.keys(limits).length ? limits : undefined,
  });
}

function defined(values: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(values).filter(([, value]) => value !== undefined),
  );
}

export function pickOperator(
  operators: OperatorView[],
  nameOrId: string,
): OperatorView {
  const wanted = nameOrId.toLowerCase();
  const found = operators.filter(
    (o) => o.id === nameOrId || o.name.toLowerCase() === wanted,
  );
  if (found.length === 1) return found[0];
  throw new Error(
    found.length
      ? `You have ${found.length} Operators named "${nameOrId}". Use the ID from \`flui operators list\`.`
      : `You have no Operator "${nameOrId}". See \`flui operators list\`.`,
  );
}

export async function findOperator(nameOrId: string): Promise<OperatorView> {
  return pickOperator(
    await agentRequestsApi().get<OperatorView[]>('/operators'),
    nameOrId,
  );
}
