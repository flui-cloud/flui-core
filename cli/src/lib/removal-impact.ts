import { RemovalPreview } from './services/cli-app.service';

export type ImpactTone = 'danger' | 'warning' | 'quiet' | 'item';

export interface ImpactLine {
  tone: ImpactTone;
  text: string;
}

/**
 * What a removal takes and what it leaves, in the order it is printed.
 * A preview that cannot be read is reported as unknown and never as "none":
 * silence is safer than a reassuring lie about someone's data.
 */
export function removalImpact(preview: RemovalPreview | null): ImpactLine[] {
  const lines: ImpactLine[] = [];
  const add = (tone: ImpactTone, text: string) => lines.push({ tone, text });
  const services = preview?.snapshotOffer ?? [];

  if (!preview?.volumesKnown) {
    add(
      'warning',
      'The volumes this would delete could not be read from the cluster.',
    );
    add('warning', 'Assume data will be lost — it is not known to be none.');
  }
  if (!preview) {
    add(
      'warning',
      'The databases created for this app could not be listed, so they are left in place.',
    );
  }
  if (preview?.dataWarning) add('danger', preview.dataWarning);
  for (const service of services) {
    add('item', `${service.serviceName} (${service.block})`);
  }
  for (const volume of preview?.volumes ?? []) {
    add(
      'item',
      `${volume.sizeLabel.padEnd(9)} ${volume.namespace}/${volume.name}  (${volume.applicationName})`,
    );
  }
  if (
    preview?.volumesKnown &&
    !preview.volumes.length &&
    !services.length &&
    !preview.dataWarning
  ) {
    add('quiet', 'No persistent volume is attached to this app.');
  }
  if (preview?.keptNote) add('warning', preview.keptNote);
  if (preview?.backupNote) add('quiet', preview.backupNote);
  if (preview?.previewNote) add('quiet', preview.previewNote);
  return lines;
}

/** The services named above, for the API to hold the removal to: what was not named stays. */
export function removalServices(preview: RemovalPreview | null): string[] {
  return (preview?.snapshotOffer ?? [])
    .map((service) => service.installId)
    .filter((id): id is string => !!id);
}
