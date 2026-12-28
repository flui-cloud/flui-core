import { Injectable } from '@nestjs/common';
import type { Observation } from '../action-cycle/commands/command-observer.service';
import type {
  OutcomeProbe,
  OutcomeQuestion,
} from '../action-cycle/commands/outcome-probe';
import { ClusterDnsZoneService } from './services/cluster-dns-zone.service';

/** Right after the change the cluster still shows the answer it had before. */
const SETTLES_IN_MS = 15_000;

/** The certificate account is accepted by its provider some time after the settings are saved. */
@Injectable()
export class IssuerReadyProbe implements OutcomeProbe {
  constructor(private readonly zones: ClusterDnsZoneService) {}

  async look({ args, since }: OutcomeQuestion): Promise<Observation> {
    const waiting = (says: string): Observation => ({ state: 'waiting', says });
    if (Date.now() - since.getTime() < SETTLES_IN_MS) {
      return waiting('Saved. Waiting for the certificate provider to accept.');
    }
    const wildcard = args?.params.type === 'dns';
    const issuers = (
      await this.zones.getIssuers(args?.params.clusterId)
    ).filter(({ name }) => name.endsWith('-wildcard') === wildcard);
    const open = issuers.find((issuer) => !issuer.ready);
    if (issuers.length < 2 || open) {
      return waiting(
        `The certificate provider has not accepted the settings yet${open?.message ? `: ${open.message}` : '.'}`,
      );
    }
    return {
      state: 'succeeded',
      says: 'The certificate provider accepted the settings, and new certificates use them.',
    };
  }
}
