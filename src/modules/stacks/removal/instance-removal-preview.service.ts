import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import { formatStorageBytes } from '../../../common/utils/storage-quantity.util';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ApplicationKind } from '../../applications/enums/application-kind.enum';
import { installIdOf } from '../../applications/services/application-grouping.core';
import { RemovalPreviewVolumeDto } from '../../catalog/dto/removal-preview.dto';
import { RemovalPreviewService } from '../../catalog/services/removal-preview.service';
import { DB_ENGINE_LABEL } from '../../database-console/engine/engine-profile';
import { StackInstanceEntity } from '../entities/stack-instance.entity';
import { nameOf } from './removal-scope';

export interface InstanceRemovalPreview {
  applications: { id: string; name: string }[];
  databases: { id: string; name: string; engine: string | null }[];
  volumes: RemovalPreviewVolumeDto[];
  totalBytes: number;
  totalLabel: string;
  /** False when the cluster could not say what storage there is. */
  volumesKnown: boolean;
  /** What a person has to confirm. Null when nothing it holds can be lost. */
  dataWarning: string | null;
  notes: string[];
}

/** What removing an instance takes away, read the way the removal of an application reads it. */
@Injectable()
export class InstanceRemovalPreviewService {
  constructor(
    @InjectRepository(ApplicationEntity)
    private readonly applications: Repository<ApplicationEntity>,
    private readonly previews: RemovalPreviewService,
  ) {}

  async preview(
    instance: Pick<StackInstanceEntity, 'id'>,
  ): Promise<InstanceRemovalPreview> {
    const apps = await this.applications.find({
      where: { stackInstanceId: instance.id, deletedAt: IsNull() },
      order: { createdAt: 'ASC' },
    });
    const databases = apps
      .filter((a) => a.kind === ApplicationKind.DATABASE)
      .map((a) => ({
        id: a.id,
        name: nameOf(a),
        engine: a.labels?.[DB_ENGINE_LABEL] ?? null,
      }));
    const volumes = new Map<string, RemovalPreviewVolumeDto>();
    const notes = new Set<string>();
    let volumesKnown = true;
    // Every application is asked about on its own, so none is taken for a service that goes along.
    for (const app of onePerInstall(apps)) {
      const found = await this.previews.preview(app.id, []);
      for (const v of found.volumes) volumes.set(`${v.namespace}/${v.name}`, v);
      if (!found.volumesKnown) volumesKnown = false;
      for (const note of [found.note, found.backupNote]) {
        if (note) notes.add(note);
      }
    }
    const all = [...volumes.values()];
    const totalBytes = all.reduce((sum, v) => sum + v.requestedBytes, 0);
    return {
      applications: apps.map((a) => ({ id: a.id, name: nameOf(a) })),
      databases,
      volumes: all,
      totalBytes,
      totalLabel: formatStorageBytes(totalBytes),
      volumesKnown,
      dataWarning: warn(databases, all.length, totalBytes),
      notes: [...notes],
    };
  }
}

function onePerInstall(apps: ApplicationEntity[]): ApplicationEntity[] {
  return [...new Map(apps.map((a) => [installIdOf(a) ?? a.id, a])).values()];
}

function warn(
  databases: { name: string }[],
  volumes: number,
  totalBytes: number,
): string | null {
  const names = databases.map((d) => `"${d.name}"`).join(', ');
  const where = volumes === 1 ? '1 volume' : `${volumes} volumes`;
  const stored = volumes ? `${formatStorageBytes(totalBytes)} in ${where}` : '';
  if (names) {
    return `The data of ${names} goes with this instance${stored ? `, ${stored} in all` : ''}. It cannot be undone.`;
  }
  return stored
    ? `The data of this instance goes with it: ${stored}. It cannot be undone.`
    : null;
}
