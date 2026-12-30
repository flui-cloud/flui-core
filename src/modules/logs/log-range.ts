import { BadRequestException } from '@nestjs/common';
import { ApplicationEntity } from '../applications/entities/application.entity';
import { Workload } from './log-line.core';

const HOUR_MS = 3_600_000;
const KEPT_MS = 7 * 24 * HOUR_MS;

export const nsOf = (ms: number) => String(BigInt(ms) * 1_000_000n);

export const workloadOf = (app: ApplicationEntity): Workload => ({
  clusterId: app.clusterId,
  namespace: app.k8sNamespace,
  container: app.slug,
});

export interface Range {
  from: number;
  to: number;
}

export function rangeOf(query: { from?: string; to?: string }): Range {
  const now = Date.now();
  if ([query.from, query.to].some((at) => at && Number.isNaN(Date.parse(at)))) {
    throw new BadRequestException(
      '`from` or `to` is a day that does not exist.',
    );
  }
  const to = Math.min(query.to ? Date.parse(query.to) : now, now);
  const from = Math.max(
    query.from ? Date.parse(query.from) : to - HOUR_MS,
    now - KEPT_MS,
  );
  if (from >= to) {
    throw new BadRequestException(
      'Lines are kept for 7 days, and `from` has to come before `to`.',
    );
  }
  return { from, to };
}
