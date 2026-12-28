import type { OutcomeAnswer } from '../action-cycle/commands/command-outcome.core';
import type { AlertDestinationTestResultDto } from './dto/alert-destination.dto';

export function testAlertSent(result: unknown): OutcomeAnswer {
  const answer = result as Partial<AlertDestinationTestResultDto> | null;
  if (answer?.ok) {
    return { state: 'succeeded', says: 'The test alert was delivered.' };
  }
  const why =
    answer?.error || (answer?.status ? `it answered ${answer.status}` : '');
  return {
    state: 'failed',
    reason: 'not_delivered',
    says: `The test alert was not delivered${why ? `: ${why}` : '.'}`,
  };
}
