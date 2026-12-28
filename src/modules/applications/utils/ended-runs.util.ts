import { SCHEDULED_JOB_LABEL } from '../services/scheduled-job-mapping.util';

export interface EndedRun {
  schedule: string;
  jobName: string;
  succeeded: boolean;
  startedAt: Date;
}

/**
 * Runs that will not be tried again. A failed attempt with another one still
 * to come is not an ended run, so the counters are not enough: only the
 * condition says it is over.
 */
export function endedRunsOf(jobs: Record<string, any>[]): EndedRun[] {
  const out: EndedRun[] = [];
  for (const job of jobs) {
    const schedule = job?.metadata?.labels?.[SCHEDULED_JOB_LABEL];
    const startedAt = new Date(
      job?.status?.startTime ?? job?.metadata?.creationTimestamp ?? Number.NaN,
    );
    const conditions: Array<{ type?: string; status?: string }> =
      job?.status?.conditions ?? [];
    const holds = (type: string) =>
      conditions.some((c) => c.type === type && c.status === 'True');
    const succeeded = holds('Complete');
    if (!schedule || Number.isNaN(startedAt.getTime())) continue;
    if (!succeeded && !holds('Failed')) continue;
    out.push({
      schedule,
      jobName: job.metadata.name,
      succeeded,
      startedAt,
    });
  }
  return out.sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime());
}

/** How many of the last runs failed in a row, up to and including the newest. */
export function failuresInARow(runs: EndedRun[]): number {
  const good = runs.findIndex((r) => r.succeeded);
  return good === -1 ? runs.length : good;
}
