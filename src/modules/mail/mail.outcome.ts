import type { OutcomeAnswer } from '../action-cycle/commands/command-outcome.core';

interface PublishedDomain {
  domain: string;
  verified: boolean;
  canWrite: boolean;
  outstanding: unknown[];
  error?: string;
}

const records = (n: number): string => `${n} DNS record${n === 1 ? '' : 's'}`;

/** The domain can be registered while its records are still missing, and then no mail leaves. */
export function mailDomainPublished(result: unknown): OutcomeAnswer {
  const answer = result as PublishedDomain | null;
  if (!answer) {
    return {
      state: 'uncertain',
      reason: 'no_answer',
      says: 'The domain was sent to the mail provider, but its answer is missing.',
    };
  }
  const left = answer.outstanding?.length ?? 0;
  if (answer.error) {
    return {
      state: 'failed',
      reason: 'records_missing',
      says: `${answer.domain} was registered, but ${records(left)} could not be written: ${answer.error}`,
    };
  }
  if (left > 0) {
    return {
      state: 'failed',
      reason: 'records_missing',
      says: answer.canWrite
        ? `${answer.domain} was registered, but ${records(left)} still have to be added.`
        : `${answer.domain} was registered, but Flui cannot write to its DNS. Add ${records(left)} where the domain is managed.`,
    };
  }
  return {
    state: 'succeeded',
    says: answer.verified
      ? `${answer.domain} is ready to send mail.`
      : `The DNS records of ${answer.domain} are in place. The mail provider still has to check them, which can take some minutes.`,
  };
}
