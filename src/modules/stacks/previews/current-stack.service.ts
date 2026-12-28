import { isDeepStrictEqual } from 'node:util';
import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import { StackEntity } from '../entities/stack.entity';

/** A stack as it is now, for whoever read it some time ago. */
@Injectable()
export class CurrentStackService {
  constructor(
    @InjectRepository(StackEntity)
    private readonly stacks: Repository<StackEntity>,
  ) {}

  now(id: string): Promise<StackEntity | null> {
    return this.stacks.findOne({ where: { id, deletedAt: IsNull() } });
  }

  /** Asked right before anything is made, changed or removed. Otherwise the next look goes by what is set now. */
  async isStillSet({
    id,
    previews,
    forkPreviews = null,
  }: StackEntity): Promise<boolean> {
    const now = await this.now(id);
    return (
      !!now &&
      isDeepStrictEqual(now.previews, previews) &&
      isDeepStrictEqual(now.forkPreviews ?? null, forkPreviews)
    );
  }
}
