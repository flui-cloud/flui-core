import { ForbiddenException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ApplicationEntity } from '../../../applications/entities/application.entity';
import {
  ApplicationAccessService,
  ProjectTarget,
} from '../../../applications/services/application-access.service';
import { ApiKeyEntity } from '../../../auth/entities/api-key.entity';
import { AuthenticatedUser } from '../../../auth/interfaces/authenticated-user.interface';
import { IAM_PERMISSION } from '../../../iam/constants/iam-permissions';
import { ActingPersonService } from '../../previews/acting-person.service';
import type { RealDataRequest } from './real-data.core';

/** What it takes to have an application backed up before each of its releases, too. */
export const TAKES_BACKUPS = IAM_PERMISSION.APP_WRITE;

type Asked = Pick<RealDataRequest, 'by' | 'keyId'>;

/**
 * Whether whoever asked for real data may still have it, looked at again right
 * before any of it moves: a role taken away or a key revoked meanwhile stops it.
 */
@Injectable()
export class AskingPersonService {
  constructor(
    private readonly people: ActingPersonService,
    private readonly access: ApplicationAccessService,
    @InjectRepository(ApiKeyEntity)
    private readonly keys: Repository<ApiKeyEntity>,
  ) {}

  async assertMayCopy(
    asked: Asked,
    sources: ApplicationEntity[],
    to: ProjectTarget,
  ): Promise<void> {
    const person = await this.whoeverAsked(asked);
    await this.access.assertCanCopyData(person, sources, to);
  }

  /** A backup is taken of the original itself, and stays there. */
  async assertMayBackUp(
    asked: Asked,
    source: ApplicationEntity,
  ): Promise<void> {
    const person = await this.whoeverAsked(asked);
    await this.access.assertCan(person, TAKES_BACKUPS, source);
  }

  /** The same right as for stopping each of them by hand. */
  async assertMayStop(asked: Asked, apps: ApplicationEntity[]): Promise<void> {
    const person = await this.whoeverAsked(asked);
    for (const app of apps) {
      await this.access.assertCan(person, IAM_PERMISSION.SCALE_EXECUTE, app);
    }
  }

  private async whoeverAsked(asked: Asked): Promise<AuthenticatedUser> {
    const person = await this.asTheyAreNow(asked);
    if (person) return person;
    throw new ForbiddenException(
      'Whoever asked for the data of the original no longer has access to Flui, or the key it was asked with is no longer valid.',
    );
  }

  private async asTheyAreNow({
    by,
    keyId,
  }: Asked): Promise<AuthenticatedUser | null> {
    const person = await this.people.find(by);
    if (!person || !keyId) return person;
    const key = await this.keys.findOne({ where: { id: keyId } });
    if (
      !key ||
      key.revoked ||
      key.pausedAt ||
      key.userId !== by ||
      (key.expiresAt && key.expiresAt <= new Date())
    ) {
      return null;
    }
    return {
      ...person,
      scopes: key.scopes ?? undefined,
      applicationIds: key.applicationIds ?? undefined,
      projectIds: key.projectIds ?? undefined,
      temporaryInstancesOnly: key.temporaryInstancesOnly ?? undefined,
    };
  }
}
