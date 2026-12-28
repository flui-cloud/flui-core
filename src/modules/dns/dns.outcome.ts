import type { OutcomeAnswer } from '../action-cycle/commands/command-outcome.core';
import type { AcmeResolversDto } from './dto/cert-diagnostics-response.dto';
import type { ClusterWildcardResponseDto } from './dto/cluster-wildcard-response.dto';

export function wildcardPublished(result: unknown): OutcomeAnswer {
  const answer = result as ClusterWildcardResponseDto | null;
  const name = answer?.fqdn ?? 'the wildcard address';
  switch (answer?.status) {
    case 'published':
      return {
        state: 'succeeded',
        says: `${name} is published and points at this cluster.`,
      };
    case 'foreign':
      return {
        state: 'failed',
        reason: 'foreign',
        says: `Nothing was changed: ${name} already points somewhere else${answer.actualValue ? ` (${answer.actualValue})` : ''}.`,
      };
    case 'unavailable':
      return {
        state: 'failed',
        reason: 'no_address',
        says: 'Nothing was published: the cluster has no public address yet.',
      };
    case 'absent':
      return {
        state: 'failed',
        reason: 'absent',
        says: `${name} was not published.`,
      };
    default:
      return {
        state: 'uncertain',
        reason: 'not_verified',
        says: 'The DNS provider could not be read, so Flui does not know whether the address is published.',
      };
  }
}

export function publicResolversSet(result: unknown): OutcomeAnswer {
  const answer = result as AcmeResolversDto | null;
  if (!answer) {
    return {
      state: 'uncertain',
      reason: 'not_verified',
      says: 'The change was sent, but Flui could not read the certificate service to check it.',
    };
  }
  if (!answer.pinned) {
    return {
      state: 'failed',
      reason: 'not_applied',
      says: 'New addresses are still checked through the cluster, not through public name servers.',
    };
  }
  return {
    state: 'succeeded',
    says: answer.changed
      ? 'New addresses are now checked through public name servers. The certificate service is restarting once.'
      : 'New addresses were already checked through public name servers.',
  };
}
