interface RecentJob {
  id: string;
  policyId?: string | null;
  status: string;
  createdAt: Date;
  metadata?: Record<string, unknown> | null;
}

const FAILED = new Set(['failed', 'cancelled']);

/** A run that copied nothing only because its volumes wait for a person's decision. */
function waitingOnDecision(job: RecentJob): boolean {
  const waiting = job.metadata?.volumesNeedingDecision;
  const failed = job.metadata?.volumesFailed;
  return (
    Array.isArray(waiting) &&
    waiting.length > 0 &&
    !(Array.isArray(failed) && failed.length > 0)
  );
}

function hasFailed(job: RecentJob): boolean {
  return FAILED.has(job.status) && !waitingOnDecision(job);
}

/**
 * Failed runs still worth a word: a policy counts only while its newest run
 * failed, since a later success has already answered the failure. A run no
 * policy owns counts on its own. A run held up by volumes awaiting a decision
 * is not a failure: the status asks for that decision instead.
 */
export function unresolvedFailures(jobs: RecentJob[]): number {
  const newestByPolicy = new Map<string, RecentJob>();
  let adHoc = 0;
  for (const job of jobs) {
    if (!job.policyId) {
      if (hasFailed(job)) adHoc++;
      continue;
    }
    const seen = newestByPolicy.get(job.policyId);
    if (!seen || job.createdAt > seen.createdAt) {
      newestByPolicy.set(job.policyId, job);
    }
  }
  const policies = [...newestByPolicy.values()].filter(hasFailed).length;
  return policies + adHoc;
}
