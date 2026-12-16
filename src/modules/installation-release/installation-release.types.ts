import {
  ClusterDnsPlan,
  DnsReleaseOutcome,
} from '../dns/utils/dns-release.core';
import {
  DestinationReleasePlan,
  DestinationReleaseResult,
} from '../backups/utils/destination-release.util';

export interface InstallationReleasePlan {
  /** The control cluster this installation runs on, so a caller can check it is talking to the one it means. */
  controlCluster: { id: string; name: string } | null;
  clusters: ClusterDnsPlan[];
  destinations: DestinationReleasePlan[];
}

export interface KeptDestination {
  destinationId: string;
  name: string;
  bucket: string;
  reason: string;
}

export interface InstallationReleaseResult {
  dns: DnsReleaseOutcome;
  backups: {
    deleted: boolean;
    destinations: DestinationReleaseResult[];
    kept: KeptDestination[];
  };
}
