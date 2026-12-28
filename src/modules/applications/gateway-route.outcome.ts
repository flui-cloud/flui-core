import type { OutcomeAnswer } from '../action-cycle/commands/command-outcome.core';

export function routeRemoved(result: unknown): OutcomeAnswer {
  const answer = result as { clusterCleaned?: boolean } | null;
  if (answer?.clusterCleaned === false) {
    return {
      state: 'failed',
      reason: 'partly_done',
      says: 'The address was removed from Flui, but the cluster could not be reached to take it down: it may still answer.',
    };
  }
  return { state: 'succeeded', says: 'The address was removed.' };
}
