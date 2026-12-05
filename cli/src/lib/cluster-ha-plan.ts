import chalk from 'chalk';
import { ApiClient } from './api-client';

/** The sizes asked for, in order; the node size alone when none were. */
export function sizesOf(raw: string | undefined, nodeSize: string): string[] {
  const sizes = (raw ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return sizes.length ? sizes : [nodeSize];
}

export function nodeLines(plan: HaPlan | null, workerCount: number): string[] {
  if (!plan) return [`  ${chalk.bold('Worker nodes:')} ${workerCount}`];
  const width = Math.max(
    6,
    ...plan.servers.map((s) => s.zone.length),
    ...plan.later.map((zone) => zone.length),
  );
  return [
    `  ${chalk.bold('Availability:')} three locations (${plan.region})`,
    ...plan.servers.map((s) => {
      const role = s.role === 'data' ? 'copies of data' : 'votes';
      const first = s.first ? ', starts the cluster' : '';
      return `                ${s.zone.padEnd(width)} ${s.shape.padEnd(8)} ${role}${first}`;
    }),
    ...plan.later.map(
      (zone) =>
        `                ${zone.padEnd(width)} ${chalk.yellow('none available now: add it later')}`,
    ),
    ...(plan.measured === false
      ? [
          chalk.dim(
            '                The provider declares these as close zones of one region; Flui has not measured them yet.',
          ),
        ]
      : []),
  ];
}

export function haRequest(
  ha: boolean,
  sizes: string[],
  completeLater: boolean,
): Record<string, unknown> {
  if (!ha) return {};
  return {
    highAvailability: 'three-locations',
    shapes: sizes,
    ...(completeLater ? { completeLater: true } : {}),
  };
}

export interface HaPlan {
  region: string;
  measured?: boolean;
  servers: Array<{
    zone: string;
    shape: string;
    role: 'data' | 'vote';
    first: boolean;
  }>;
  later: string[];
}

/** The plan was asked for and the API said it cannot be done. */
export class HaPlanRefused extends Error {}

export async function fetchHaPlan(
  apiClient: ApiClient,
  ha: boolean,
  query: {
    provider: string;
    region: string;
    shapes: string[];
    completeLater: boolean;
  },
): Promise<HaPlan | null> {
  if (!ha) return null;
  const params = new URLSearchParams({
    provider: query.provider,
    region: query.region,
    shapes: query.shapes.join(','),
    completeLater: String(query.completeLater),
  });
  const plan = await apiClient.get<
    HaPlan & {
      layoutAvailable: boolean;
      possible: boolean;
      refusal: string | null;
    }
  >(`/infrastructure/clusters/high-availability/plan?${params}`);
  if (!plan.possible) {
    throw new HaPlanRefused(
      plan.refusal ?? 'This cluster cannot be created across three locations.',
    );
  }
  return plan;
}
