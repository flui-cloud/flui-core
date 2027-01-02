import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository as TypeOrmRepository, In, IsNull, Not } from 'typeorm';
import { CatalogInstallEntity } from '../entities/catalog-install.entity';
import { CatalogInstallStatus } from '../enums/catalog-install-status.enum';
import type { InstallResume } from '../utils/last-steps';
import { InstancePlace } from '../../stacks/core/stack-instance-names.core';
import { joinInstance } from '../../stacks/repositories/join-instance';

const LEAVING = [
  CatalogInstallStatus.UNINSTALLING,
  CatalogInstallStatus.UNINSTALLED,
];

@Injectable()
export class CatalogInstallRepository {
  constructor(
    @InjectRepository(CatalogInstallEntity)
    private readonly repository: TypeOrmRepository<CatalogInstallEntity>,
  ) {}

  async create(
    data: Partial<CatalogInstallEntity>,
  ): Promise<CatalogInstallEntity> {
    const entity = this.repository.create(data);
    return entity.stackInstanceId
      ? joinInstance(this.repository, entity)
      : this.repository.save(entity);
  }

  async existingResolvedFqdns(hosts: string[]): Promise<string[]> {
    if (hosts.length === 0) return [];
    const rows = await this.repository.find({
      where: { resolvedFqdn: In(hosts), deletedAt: IsNull() },
      select: ['resolvedFqdn'],
    });
    return rows
      .map((r) => r.resolvedFqdn)
      .filter((fqdn): fqdn is string => !!fqdn);
  }

  async findById(id: string): Promise<CatalogInstallEntity | null> {
    return this.repository.findOne({
      where: { id, deletedAt: IsNull() },
      relations: ['definition'],
    });
  }

  async findBySlug(slug: string): Promise<CatalogInstallEntity | null> {
    return this.repository.findOne({
      where: { slug, deletedAt: IsNull() },
      relations: ['definition'],
    });
  }

  /** What is installed as one component of a temporary instance. */
  async findAtPlace(
    place: InstancePlace,
  ): Promise<CatalogInstallEntity | null> {
    return this.repository.findOne({
      where: {
        stackInstanceId: place.stackInstanceId,
        componentName: place.componentName,
        deletedAt: IsNull(),
      },
    });
  }

  async listByCluster(clusterId: string): Promise<CatalogInstallEntity[]> {
    return this.repository.find({
      where: { clusterId, deletedAt: IsNull() },
      relations: ['definition'],
      order: { createdAt: 'DESC' },
    });
  }

  /**
   * What an install in progress writes about itself. Once it is being
   * uninstalled it has one way forward, and the writes of work that was
   * already running end here. False when nothing was written.
   */
  async updateStatus(
    id: string,
    status: CatalogInstallStatus,
    errorMessage?: string,
  ): Promise<boolean> {
    const result = await this.repository.update(
      { id, deletedAt: IsNull(), status: Not(In(LEAVING)) },
      { status, errorMessage },
    );
    return result?.affected !== 0;
  }

  /** Marks the install as leaving. False when it was already, so two requests start one uninstall. */
  async beginUninstall(id: string, operationId: string): Promise<boolean> {
    const result = await this.repository.update(
      { id, deletedAt: IsNull(), status: Not(In(LEAVING)) },
      {
        status: CatalogInstallStatus.UNINSTALLING,
        operationId,
        errorMessage: null,
      },
    );
    return result?.affected !== 0;
  }

  /** Puts another operation behind an uninstall. False when somebody else already did. */
  async reopenUninstall(
    id: string,
    previousOperationId: string | null,
    operationId: string,
  ): Promise<boolean> {
    const result = await this.repository.update(
      {
        id,
        deletedAt: IsNull(),
        status: CatalogInstallStatus.UNINSTALLING,
        operationId: previousOperationId ?? IsNull(),
      },
      { operationId, errorMessage: null },
    );
    return result?.affected !== 0;
  }

  /** Puts a failed install back to work. False when somebody else already did, or it is leaving. */
  async reopenFailed(
    id: string,
    operationId: string,
    resume: InstallResume | null,
  ): Promise<boolean> {
    const result = await this.repository.update(
      { id, deletedAt: IsNull(), status: CatalogInstallStatus.FAILED },
      {
        status: CatalogInstallStatus.PENDING,
        operationId,
        errorMessage: null,
        resume,
      },
    );
    return result?.affected !== 0;
  }

  /** Undoes `reopenFailed` when nothing was queued after it. */
  async closeAgain(
    { id, operationId, errorMessage, resume }: CatalogInstallEntity,
    reopenedWith: string,
  ): Promise<void> {
    await this.repository.update(
      { id, operationId: reopenedWith, status: CatalogInstallStatus.PENDING },
      {
        status: CatalogInstallStatus.FAILED,
        operationId,
        errorMessage,
        resume,
      },
    );
  }

  /** Failed installs Flui may finish by itself. */
  async findStoppedShort(): Promise<CatalogInstallEntity[]> {
    return this.repository.find({
      where: {
        status: CatalogInstallStatus.FAILED,
        deletedAt: IsNull(),
        resume: Not(IsNull()),
      },
      relations: ['definition'],
      order: { updatedAt: 'ASC' },
    });
  }

  async findUninstalling(): Promise<CatalogInstallEntity[]> {
    return this.repository.find({
      where: {
        status: CatalogInstallStatus.UNINSTALLING,
        deletedAt: IsNull(),
      },
      order: { updatedAt: 'ASC' },
    });
  }

  /** Whether the install still exists and nobody asked for it to go. */
  async isWanted(id: string): Promise<boolean> {
    const row = await this.repository.findOne({
      where: { id, deletedAt: IsNull() },
      select: { id: true, status: true },
    });
    return !!row && !LEAVING.includes(row.status);
  }

  async update(id: string, data: Partial<CatalogInstallEntity>): Promise<void> {
    await this.repository.update({ id }, data);
  }

  async softDelete(id: string): Promise<void> {
    await this.repository.update({ id }, { deletedAt: new Date() });
  }
}
