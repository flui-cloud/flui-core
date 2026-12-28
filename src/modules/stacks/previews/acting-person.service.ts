import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  IdentityRole,
  USER_KIND,
  UserEntity,
} from '../../auth/entities/user.entity';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';

/** Of the installation, as Flui has them on record since they last signed in. */
export const isAdministrator = (person: AuthenticatedUser | null): boolean =>
  !!person && (person.isAdmin || person.role === IdentityRole.ADMIN);

/**
 * A person as they are now, for what Flui does later in their name. They have
 * what Flui has on record for them, and nothing a sign-in of theirs brought.
 */
@Injectable()
export class ActingPersonService {
  constructor(
    @InjectRepository(UserEntity)
    private readonly users: Repository<UserEntity>,
  ) {}

  /** Null for somebody who is gone, blocked, or only visiting. */
  async find(userId: string | null): Promise<AuthenticatedUser | null> {
    const person =
      userId && (await this.users.findOne({ where: { id: userId } }));
    if (!person || person.blockedAt || person.kind === USER_KIND.VISITOR) {
      return null;
    }
    const { id, email, name, role, isAdmin } = person;
    return { userId: id, email, name, role, isAdmin, roles: {} };
  }
}
