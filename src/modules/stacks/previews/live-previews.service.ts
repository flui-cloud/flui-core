import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import { StackInstanceEntity } from '../entities/stack-instance.entity';
import type { Live } from './preview-settings.core';

/** The instances of a stack there are now, by what each was made for. */
@Injectable()
export class LivePreviewsService {
  constructor(
    @InjectRepository(StackInstanceEntity)
    private readonly instances: Repository<StackInstanceEntity>,
  ) {}

  async liveOf(stackId: string): Promise<Map<string, Live>> {
    const live = await this.instances.find({
      where: { stackId, cleaningSince: IsNull() },
      select: {
        id: true,
        originKey: true,
        origin: true,
        versions: true,
        expiresAt: true,
        code: true,
        projectId: true,
        clusterId: true,
        requestedBy: true,
      },
    });
    return new Map(live.map((i) => [i.originKey, i]));
  }
}
