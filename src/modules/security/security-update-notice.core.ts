import { AlertEventStatus } from '../observability/entities/alert-event.entity';
import type { IncomingAlert } from '../observability/services/alert-events.service';
import { ExposureBlock, ExposureItem } from './exposure.core';

export const SECURITY_UPDATE_ALERT = 'FluiSecurityUpdate';
export const SECURITY_UPDATE_FINGERPRINT = 'security-update';
export const SECURITY_UPDATE_KIND = 'security';
const IMAGES_NAMED = 5;

/**
 * On while a published Flui release fixes something that runs here. It goes
 * off only on a complete reading: findings, a release index or a cluster that
 * could not be read leave it as it was, so silence is never taken for a fix.
 */
export function securityUpdateStatus(
  exposure: ExposureBlock,
  read: boolean,
): AlertEventStatus | null {
  if (exposure.update) return 'firing';
  return read && exposure.unreachableClusters.length === 0 ? 'resolved' : null;
}

export function securityUpdateAlert(
  exposure: ExposureBlock,
  status: AlertEventStatus,
  startsAt: Date,
  now: Date,
): IncomingAlert {
  const version = exposure.update?.version;
  return {
    fingerprint: SECURITY_UPDATE_FINGERPRINT,
    status,
    startsAt,
    endsAt: status === 'resolved' ? now : null,
    alertname: SECURITY_UPDATE_ALERT,
    severity: 'critical',
    fluiKind: SECURITY_UPDATE_KIND,
    labels: {
      alertname: SECURITY_UPDATE_ALERT,
      ...(version ? { release: version } : {}),
    },
    annotations: annotationsOf(exposure),
  };
}

function annotationsOf(exposure: ExposureBlock): Record<string, string> {
  if (!exposure.update) {
    return {
      summary:
        'Nothing that runs waits any more on a Flui release for a security fix',
      description:
        'The images a published Flui release fixed now run in their fixed build, or no longer run.',
    };
  }
  const { version, fixes } = exposure.update;
  const fixed = exposure.items.filter((i) => i.fix === 'platform-update');
  const named = fixed.slice(0, IMAGES_NAMED).map(imageLine);
  const more = fixed.length - named.length;
  if (more > 0) named.push(`${more} more`);
  return {
    summary: `Flui ${version} fixes vulnerabilities in ${fixes} image${fixes === 1 ? '' : 's'} that run here`,
    description: [
      `Flui ${version} is released and replaces ${named.join('; ')}.`,
      'Update from the Updates page of the dashboard or with `flui env upgrade`; the Security page lists every image.',
    ].join(' '),
  };
}

function imageLine(item: ExposureItem): string {
  const carries = [
    item.exploited > 0 ? `${item.exploited} exploited` : null,
    item.critical > 0 ? `${item.critical} critical` : null,
  ]
    .filter(Boolean)
    .join(' and ');
  return `${item.component} ${item.running} (${carries})`;
}
