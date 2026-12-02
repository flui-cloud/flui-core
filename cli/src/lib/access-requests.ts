import chalk from 'chalk';
import { Errors } from '@oclif/core';
import { ApiClient } from './api-client';
import { ConfigStorage } from './config-storage';

export interface AccessRequestView {
  id: string;
  requesterEmail: string;
  scopeLabel: string;
  reason: string;
  durationMinutes: number;
  status: string;
  decidedBy: string | null;
  decisionNote: string | null;
  createdAt: string;
}

export const ACCESS_REQUESTS = '/iam/access-requests';

const refused = (error: unknown): never => {
  throw new Errors.CLIError((error as Error).message, { exit: 1 });
};

/** The API's refusal printed as the sentence it is, not as a stack. */
export function accessRequestsApi() {
  const config = new ConfigStorage();
  const client = new ApiClient({
    baseUrl: config.getApiUrlOrThrow(),
    apiKey: config.getApiKeyOrThrow(),
  });
  return {
    get: <T>(path: string) => client.get<T>(path).catch(refused),
    post: <T>(path: string, body: unknown) =>
      client.post<T>(path, body).catch(refused),
  };
}

/** `2h`, `90m`: the request's length in minutes. */
export function requestMinutes(input: string): number {
  const match = /^(\d+)\s*([mh])$/i.exec(input.trim());
  if (!match) throw new Error('--for takes minutes or hours, like 90m or 2h.');
  const amount = Number(match[1]);
  return match[2].toLowerCase() === 'h' ? amount * 60 : amount;
}

export function lengthOf(minutes: number): string {
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (!hours) return `${rest} min`;
  return rest ? `${hours} h ${rest} min` : `${hours} h`;
}

const STATUS_COLOUR: Record<string, (text: string) => string> = {
  pending: chalk.yellow,
  approved: chalk.green,
};

export function printAccessRequest(r: AccessRequestView): void {
  const status = (STATUS_COLOUR[r.status] ?? chalk.dim)(r.status);
  console.log(
    `${chalk.bold(r.id)}  ${status}  ${r.requesterEmail} → ${r.scopeLabel} for ${lengthOf(r.durationMinutes)}`,
  );
  console.log(`  ${r.reason}`);
  if (r.decidedBy) {
    const note = r.decisionNote ? `: ${r.decisionNote}` : '';
    console.log(chalk.dim(`  ${r.status} by ${r.decidedBy}${note}`));
  }
}
