import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Repository } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { installIdOf } from '../../applications/services/application-grouping.core';
import { ApplicationServiceEntity } from '../../attached-services/entities/application-service.entity';
import { CatalogInstallEntity } from '../../catalog/entities/catalog-install.entity';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import { StackLink, linksBetween } from '../core/stack-links.core';

/**
 * Reads the links among applications the caller has already been shown.
 * Encrypted variables are opened here, matched and dropped: only the name of
 * the variable leaves.
 */
@Injectable()
export class StackLinksService {
  constructor(
    @InjectRepository(CatalogInstallEntity)
    private readonly installs: Repository<CatalogInstallEntity>,
    @InjectRepository(ApplicationServiceEntity)
    private readonly services: Repository<ApplicationServiceEntity>,
    private readonly encryption: EncryptionService,
  ) {}

  /** `from` limits whose variables are read; every application can be a target. */
  async among(
    apps: ApplicationEntity[],
    from?: ReadonlySet<string>,
  ): Promise<StackLink[]> {
    const users = from ? apps.filter((a) => from.has(a.id)) : apps;
    if (users.length === 0) return [];
    const installIds = [
      ...new Set(users.map(installIdOf).filter((id): id is string => !!id)),
    ];
    const [services, installs] = await Promise.all([
      this.services.find({
        where: {
          applicationId: In(users.map((a) => a.id)),
          deletedAt: IsNull(),
        },
      }),
      installIds.length
        ? this.installs.find({
            where: { id: In(installIds), deletedAt: IsNull() },
          })
        : [],
    ]);
    return linksBetween({
      apps: from
        ? apps.map((a) => (from.has(a.id) ? a : { ...a, env: [] }))
        : apps,
      installs,
      services,
      open: (sealed) => this.open(sealed),
    });
  }

  private open(sealed: string): string | null {
    try {
      return this.encryption.decrypt(sealed);
    } catch {
      return null;
    }
  }
}
