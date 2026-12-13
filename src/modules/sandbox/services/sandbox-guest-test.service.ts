import {
  Inject,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { DataSource } from 'typeorm';
import { randomUUID } from 'node:crypto';
import { OidcProviderAdminClient } from '../../oidc/services/oidc-provider-admin.service';
import { ApiKeyService } from '../../auth/services/api-key.service';
import { expandPermissionGroups } from '../../auth/constants/api-key-groups';
import { orderScopes } from '../../auth/constants/api-key-scopes';
import {
  IdentityRole,
  USER_KIND,
  UserEntity,
} from '../../auth/entities/user.entity';
import { describeError } from '../../shared/utils/error.util';
import { serviceConnection } from '../visitors/provider-connection';
import { throwawayPassword } from '../visitors/visitor-rows';
import {
  SANDBOX_GUEST_ENROLMENT,
  SandboxGuestEnrolment,
} from '../gate/sandbox-guest-enrolment';
import { SandboxTrialEntity } from '../entities/sandbox-trial.entity';

export const GUEST_TEST_ROUTE_ENV = 'SANDBOX_GUEST_TEST_ROUTE';

export const GUEST_KEY_GROUPS = [
  'apps:look',
  'apps:change',
  'apps:destroy',
  'observability:look',
  'backups:look',
  'backups:change',
];

export const GUEST_TEST_EMAIL_DOMAIN = 'guests.invalid';

const KEY_LIFETIME_MS = 24 * 3_600_000;

export interface CreatedTestGuest {
  userId: string;
  idpUserId: string;
  username: string;
  email: string;
  password: string;
  apiKey: string;
  groups: string[];
  invited: boolean;
}

export function guestTestRouteEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env[GUEST_TEST_ROUTE_ENV] === 'true';
}

/**
 * Makes one demo guest the way a first sign-in does, without a provider to
 * sign in with: an identity-provider account with a password a browser can
 * type, the local person enrolled by the same enrolment, its trial marked
 * invited so it may deploy while new areas are paused, and a key that acts as
 * it. For loading a live demo with guests who deploy.
 */
@Injectable()
export class SandboxGuestTestService {
  private readonly logger = new Logger(SandboxGuestTestService.name);

  constructor(
    private readonly oidc: OidcProviderAdminClient,
    private readonly apiKeys: ApiKeyService,
    private readonly dataSource: DataSource,
    @Inject(SANDBOX_GUEST_ENROLMENT)
    private readonly enrolment: SandboxGuestEnrolment,
  ) {}

  async create(invitedBy: string | null): Promise<CreatedTestGuest> {
    const conn = serviceConnection();
    if (!conn) {
      throw new ServiceUnavailableException(
        'The identity provider is not reachable from this API: there is no service account for it.',
      );
    }
    const { pat, host } = conn;
    const username = `guest-test-${randomUUID().replaceAll('-', '').slice(0, 8)}`;
    const email = `${username}@${GUEST_TEST_EMAIL_DOMAIN}`;
    const password = throwawayPassword();
    const { id: idpUserId } = await this.oidc.createHumanUser(pat, host, {
      userName: username,
      email,
      firstName: 'Test',
      lastName: 'Guest',
      initialPassword: password,
      passwordChangeRequired: false,
      isEmailVerified: true,
    });

    let made: { userId: string; invited: boolean };
    try {
      made = await this.dataSource.transaction(async (m) => {
        const users = m.getRepository(UserEntity);
        const user = await users.save(
          users.create({
            email,
            oidcSub: idpUserId,
            role: IdentityRole.USER,
            isAdmin: false,
            passwordHash: null,
            displayName: 'Test guest',
            kind: USER_KIND.PERSON,
          }),
        );
        const enrolled = await this.enrolment.enrol(
          { userId: user.id, email, hasProviderRoles: false },
          m,
        );
        if (!enrolled) {
          throw new ServiceUnavailableException(
            'This instance enrols no demo guests: the demo is switched off.',
          );
        }
        const marked = await m
          .getRepository(SandboxTrialEntity)
          .update({ userId: user.id }, { invitedAt: new Date(), invitedBy });
        return { userId: user.id, invited: (marked.affected ?? 0) > 0 };
      });
    } catch (error) {
      await this.oidc
        .deleteUser(pat, host, idpUserId)
        .catch((error_: unknown) =>
          this.logger.warn(
            `Could not remove test guest ${idpUserId} at the identity provider: ${describeError(error_)}`,
          ),
        );
      throw error;
    }

    const { scopes } = expandPermissionGroups(GUEST_KEY_GROUPS);
    const { plaintext } = await this.apiKeys.generateApiKey(
      `${username} (test)`,
      made.userId,
      new Date(Date.now() + KEY_LIFETIME_MS),
      orderScopes(scopes),
    );
    this.logger.log(`Test guest ${made.userId} created (${username})`);
    return {
      userId: made.userId,
      idpUserId,
      username,
      email,
      password,
      apiKey: plaintext,
      groups: GUEST_KEY_GROUPS,
      invited: made.invited,
    };
  }
}
