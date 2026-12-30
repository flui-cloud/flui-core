import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, Repository } from 'typeorm';
import { ownerUserIdFor } from '../../applications/utils/application-owner.util';
import {
  InstanceLimits,
  givenLimits,
  installationLimits,
} from '../core/instance-limits.core';
import {
  STACK_INSTANCE_SETTINGS_ROW,
  StackInstanceSettingsEntity,
} from '../entities/stack-instance-settings.entity';

@Injectable()
export class StackInstanceSettingsService {
  constructor(
    @InjectRepository(StackInstanceSettingsEntity)
    private readonly rows: Repository<StackInstanceSettingsEntity>,
  ) {}

  async installation(manager?: EntityManager): Promise<InstanceLimits> {
    const rows =
      manager?.getRepository(StackInstanceSettingsEntity) ?? this.rows;
    const row = await rows.findOne({
      where: { id: STACK_INSTANCE_SETTINGS_ROW },
    });
    return installationLimits(row?.limits);
  }

  async set(
    asked: Partial<InstanceLimits>,
    userId: string | null,
  ): Promise<InstanceLimits> {
    await this.rows.save({
      id: STACK_INSTANCE_SETTINGS_ROW,
      limits: givenLimits(asked, 'installation'),
      updatedBy: ownerUserIdFor(userId) ?? null,
    });
    return this.installation();
  }
}
