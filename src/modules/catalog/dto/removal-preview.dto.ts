import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Sensitivity } from '../../mask/decorators/sensitivity.decorator';

export class RemovalPreviewVolumeDto {
  @ApiProperty({ example: 'data-immich-postgres-0' })
  name: string;

  @ApiProperty({ example: 'p-web-team' })
  namespace: string;

  @ApiProperty({ example: '9c3f…' })
  applicationId: string;

  @ApiProperty({ example: 'immich-postgres' })
  applicationName: string;

  @ApiPropertyOptional({
    example: '10Gi',
    description: 'What the claim asks for, as Kubernetes writes it',
  })
  requested: string | null;

  @ApiProperty({ example: 10737418240 })
  requestedBytes: number;

  @ApiProperty({ example: '10 GiB' })
  sizeLabel: string;

  @ApiPropertyOptional({ example: 'flui-shared' })
  storageClass: string | null;

  @ApiPropertyOptional({ example: 'Bound' })
  phase: string | null;

  @ApiProperty({
    enum: ['label', 'tracked-resource', 'volume-claim-template'],
    description:
      'How Flui knows the claim belongs to this application. ' +
      '`volume-claim-template` ones are the invisible kind: Kubernetes made ' +
      'them and only their name points back at the application.',
  })
  attributedBy: string;
}

/**
 * A service the application attached to itself, and how to keep its data before
 * the removal takes it.
 *
 * The offer exists because the cascade is new: until now nothing removed an
 * attached database, so nobody has ever been asked. A removal that silently
 * deletes a Postgres somebody's application created for them is the one
 * outcome this whole path is built to prevent.
 */
export class RemovalSnapshotOfferDto {
  // The name comes from the manifest the caller wrote; the rest is catalog and
  // Flui vocabulary. None of it is a credential and none of it is an address.
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  @ApiProperty({ example: 'db' })
  serviceName: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ example: 'postgresql' })
  block: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiPropertyOptional({
    description:
      'Pass it back in `services` when asking for the removal: a service that ' +
      'appeared in the meantime is then left.',
  })
  installId?: string | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ description: 'The application row of the attached block.' })
  applicationId: string;

  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  @ApiProperty({ example: 'flui-postgres-a1b2' })
  applicationName: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiPropertyOptional({
    example: 'postgres',
    description:
      'The engine it declares. Null when it declares none — then there is ' +
      'no snapshot to take and the offer is informational only.',
  })
  engine: string | null;

  @Sensitivity(Sensitivity.TENANT_IDENTITY)
  @ApiPropertyOptional({
    example: 'POST /applications/9c3f…/snapshots',
    description:
      'What to call to keep the data first. Null when the block declares no ' +
      'engine Flui can snapshot.',
  })
  snapshotEndpoint: string | null;

  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  @ApiProperty({
    example:
      'Snapshot db (postgresql) before removing it — its data goes with it.',
  })
  sentence: string;
}

export class RemovalPreviewApplicationDto {
  @ApiProperty()
  id: string;

  @ApiProperty()
  name: string;

  @ApiProperty()
  slug: string;
}

/**
 * What a removal is about to take away, before it takes it.
 *
 * Read `volumesKnown` before believing an empty `volumes`: when the cluster
 * cannot be reached the honest answer is "unknown", never "nothing".
 */
export class RemovalPreviewDto {
  @ApiProperty({ enum: ['catalog-install', 'application'] })
  removes: 'catalog-install' | 'application';

  @ApiProperty({ example: 'Uninstall Immich' })
  label: string;

  @ApiProperty({ type: [RemovalPreviewApplicationDto] })
  applications: RemovalPreviewApplicationDto[];

  @ApiProperty({ type: [RemovalPreviewVolumeDto] })
  volumes: RemovalPreviewVolumeDto[];

  @ApiProperty({ example: 10737418240 })
  totalBytes: number;

  @ApiProperty({ example: '10 GiB' })
  totalLabel: string;

  @ApiProperty({
    description:
      'False when the cluster could not be read. An empty `volumes` then ' +
      'means "not known", and no surface may render it as "no data".',
  })
  volumesKnown: boolean;

  @ApiPropertyOptional({
    example:
      'This also deletes 10 GiB of data in 1 volume. It cannot be undone.',
    description:
      'The one sentence every surface shows. Null only when the removal ' +
      'provably takes no storage with it.',
  })
  dataWarning: string | null;

  @ApiPropertyOptional({
    description: 'Why the volumes could not be listed, when they could not.',
  })
  note?: string;

  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  @ApiProperty({
    type: [RemovalSnapshotOfferDto],
    description:
      'Services this application attached, each with the way to keep its ' +
      'data before the removal takes it. Empty when it attached none.',
  })
  snapshotOffer: RemovalSnapshotOfferDto[];

  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  @ApiPropertyOptional({
    example:
      '"db" (postgresql) stays, because reports uses it too. Remove it on its own when nothing needs it.',
    description:
      'Services this application attached that are left running, and why: ' +
      'another application uses them, or Flui cannot tell. Null when there ' +
      'are none.',
  })
  keptNote?: string | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiPropertyOptional({
    example:
      'Backups already taken stay in the backup storage and can be restored after this (latest 2026-09-26 21:18 UTC, kept until its retention removes it). Its backup policy stops; nothing new is backed up.',
    description:
      'What happens to the backups of what is removed. Null when it has none.',
  })
  backupNote?: string | null;

  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  @ApiPropertyOptional({
    example:
      'Flui also takes the files it added for previews out of acme/shop, or opens a pull request there to do it.',
    description:
      'What happens to the files previews of it have in its repository. Null when it has none.',
  })
  previewNote?: string | null;
}
