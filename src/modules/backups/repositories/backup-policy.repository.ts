import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { BackupPolicyEntity } from '../entities/backup-policy.entity';
import { BackupPolicyDestinationEntity } from '../entities/backup-policy-destination.entity';
import { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import { policyClusterVerdict } from '../utils/policy-cluster.util';
import { BackupEngineClass } from '../enums/backup-engine-class.enum';

@Injectable()
export class BackupPolicyRepository {
  constructor(
    @InjectRepository(BackupPolicyEntity)
    private readonly policyRepo: Repository<BackupPolicyEntity>,
    @InjectRepository(BackupPolicyDestinationEntity)
    private readonly pdRepo: Repository<BackupPolicyDestinationEntity>,
  ) {}

  create(data: Partial<BackupPolicyEntity>): BackupPolicyEntity {
    return this.policyRepo.create(data);
  }

  save(entity: BackupPolicyEntity): Promise<BackupPolicyEntity> {
    return this.policyRepo.save(entity);
  }

  findById(id: string): Promise<BackupPolicyEntity | null> {
    return this.policyRepo.findOne({
      where: { id },
      relations: ['destinations'],
    });
  }

  findByUser(userId: string): Promise<BackupPolicyEntity[]> {
    return this.policyRepo.find({
      where: { userId },
      relations: ['destinations'],
    });
  }

  findByCluster(clusterId: string): Promise<BackupPolicyEntity[]> {
    return this.policyRepo.find({
      where: { clusterId },
      relations: ['destinations'],
    });
  }

  /** The database-class policy targeting a given application, if any. */
  findDbPolicyForApp(appId: string): Promise<BackupPolicyEntity | null> {
    return this.policyRepo
      .createQueryBuilder('p')
      .leftJoinAndSelect('p.destinations', 'd')
      .where('p.engineClass = :engine', { engine: BackupEngineClass.DATABASE })
      .andWhere(
        `p."scopeSelector"->'applicationIds' @> to_jsonb(:appId::text)`,
        { appId },
      )
      .orderBy('p.createdAt', 'DESC')
      .getOne();
  }

  findDbPoliciesByEngine(engines: string[]): Promise<BackupPolicyEntity[]> {
    if (engines.length === 0) return Promise.resolve([]);
    return this.policyRepo.find({
      where: { engineClass: BackupEngineClass.DATABASE, engine: In(engines) },
    });
  }

  async clusterGone(clusterId: string): Promise<boolean> {
    const cluster = await this.policyRepo.manager.findOne(ClusterEntity, {
      where: { id: clusterId },
      select: { id: true, status: true, deletedAt: true },
      loadEagerRelations: false,
    });
    return policyClusterVerdict(cluster) === 'retire';
  }

  update(id: string, patch: Partial<BackupPolicyEntity>): Promise<unknown> {
    return this.policyRepo.update(id, patch);
  }

  delete(id: string): Promise<unknown> {
    return this.policyRepo.delete(id);
  }

  saveDestinations(
    rows: BackupPolicyDestinationEntity[],
  ): Promise<BackupPolicyDestinationEntity[]> {
    return this.pdRepo.save(rows);
  }

  removeDestinations(policyId: string): Promise<unknown> {
    return this.pdRepo.delete({ policyId });
  }
}
