import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import * as bcrypt from 'bcrypt';
import { Repository } from 'typeorm';
import { UserEntity } from '../entities/user.entity';
import { OidcIdentityDirectory } from '../../oidc/services/oidc-identity-directory.service';

export type BootstrapPasswordState = 'initial' | 'changed' | 'unknown';

export interface BootstrapPasswordView {
  /** `initial`: the password the installation was created with still signs in. */
  state: BootstrapPasswordState;
  reason?: string;
}

/**
 * Whether the bootstrap administrator's first password is still the one that
 * works, so it is never presented as valid once somebody changed it.
 */
@Injectable()
export class BootstrapAdminPasswordService {
  private readonly logger = new Logger(BootstrapAdminPasswordService.name);

  constructor(
    @InjectRepository(UserEntity)
    private readonly users: Repository<UserEntity>,
    private readonly oidc: OidcIdentityDirectory,
  ) {}

  async state(): Promise<BootstrapPasswordView> {
    try {
      return process.env.AUTH_MODE === 'local'
        ? await this.local()
        : await this.identityProvider();
    } catch (err) {
      this.logger.warn(
        `Could not tell whether the first administrator password changed: ${(err as Error).message}`,
      );
      return {
        state: 'unknown',
        reason: 'The identity provider did not answer.',
      };
    }
  }

  private async identityProvider(): Promise<BootstrapPasswordView> {
    const mustChange = await this.oidc.bootstrapAdminMustChangePassword();
    if (mustChange === null) {
      return {
        state: 'unknown',
        reason: 'The identity provider has no first administrator account.',
      };
    }
    return { state: mustChange ? 'initial' : 'changed' };
  }

  private async local(): Promise<BootstrapPasswordView> {
    const initial = process.env.ADMIN_PASSWORD;
    const email = process.env.ADMIN_EMAIL || 'admin@flui.cloud';
    const user = await this.users.findOne({ where: { email } });
    if (!initial || !user?.passwordHash) {
      return {
        state: 'unknown',
        reason: 'The first administrator or its password is not on record.',
      };
    }
    return {
      state: (await bcrypt.compare(initial, user.passwordHash))
        ? 'initial'
        : 'changed',
    };
  }
}
