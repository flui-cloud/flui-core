import { Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { LessThan, Repository } from 'typeorm';
import { SANDBOX_CONFIG, SandboxConfig } from '../sandbox.config';
import { SandboxTrialState } from '../entities/sandbox-trial.entity';
import {
  SandboxRemovedGuestEntity,
  identityHash,
} from '../entities/sandbox-removed-guest.entity';
import { GuestDataEraserService } from '../erasure/guest-data-eraser.service';
import { SandboxTrialLedger } from '../trial/sandbox-trial-ledger';
import { SandboxReserveService } from './sandbox-reserve.service';
import {
  IDENTITY_DIRECTORY,
  IIdentityDirectory,
} from '../../auth/interfaces/identity-directory.interface';
import { USER_KIND, UserEntity } from '../../auth/entities/user.entity';
import { ApiKeyEntity } from '../../auth/entities/api-key.entity';
import { UserManagementService } from '../../auth/services/user-management.service';
import { IamRoleBindingEntity } from '../../iam/entities/iam-role-binding.entity';
import { IAM_ROLE } from '../../iam/constants/iam-roles';
import { ProjectsService } from '../../projects/projects.service';
import { GitHubTokensForgetService } from '../../repositories/services/github-tokens-forget.service';
import { describeError } from '../../shared/utils/error.util';

/** Longer than any token an identity provider issued can still be accepted. */
const REMEMBER_REMOVED_MS = 7 * 86_400_000;

/**
 * Deletes the accounts of demo guests, with every way in they had and what the
 * platform kept about them. Only guests: a person the operator invited to run
 * the installation, or an administrator, is never removed here.
 */
@Injectable()
export class SandboxGuestAccountsService {
  private readonly logger = new Logger(SandboxGuestAccountsService.name);

  constructor(
    private readonly reserve: SandboxReserveService,
    private readonly projects: ProjectsService,
    private readonly userManagement: UserManagementService,
    private readonly githubTokens: GitHubTokensForgetService,
    private readonly eraser: GuestDataEraserService,
    private readonly trials: SandboxTrialLedger,
    @Inject(IDENTITY_DIRECTORY)
    private readonly directory: IIdentityDirectory,
    @Inject(SANDBOX_CONFIG) private readonly config: SandboxConfig,
    @InjectRepository(UserEntity)
    private readonly users: Repository<UserEntity>,
    @InjectRepository(ApiKeyEntity)
    private readonly apiKeys: Repository<ApiKeyEntity>,
    @InjectRepository(IamRoleBindingEntity)
    private readonly bindings: Repository<IamRoleBindingEntity>,
    @InjectRepository(SandboxRemovedGuestEntity)
    private readonly removed: Repository<SandboxRemovedGuestEntity>,
  ) {}

  /** Every key and connected account stops working; the person can still sign in and read. */
  async revokeKeys(userId: string): Promise<number> {
    const { affected } = await this.apiKeys.delete({ userId });
    await this.githubTokens.forget(userId);
    return affected ?? 0;
  }

  /** Guests nobody has seen for a while, holding no area and with no trial running. */
  async deleteIdle(now = new Date()): Promise<number> {
    await this.removed.delete({
      removedAt: LessThan(new Date(now.getTime() - REMEMBER_REMOVED_MS)),
    });
    const guests = await this.bindings.find({
      where: { principalType: 'user', role: IAM_ROLE.SANDBOX },
      select: { principalRef: true },
    });
    const before = now.getTime() - this.config.accountIdleMs;
    let deleted = 0;
    for (const ref of new Set(guests.map((g) => g.principalRef))) {
      const user = await this.users
        .findOne({ where: { id: ref } })
        .catch(() => null);
      if (!user || !isGuest(user)) continue;
      if ((user.lastSeenAt ?? user.createdAt).getTime() > before) continue;
      if (await this.reserve.hasUnfinishedFor(user.id)) continue;
      const trial = await this.trials.forUser(user.id);
      if (trial?.state === SandboxTrialState.ACTIVE) continue;
      try {
        await this.delete(user, now);
        deleted += 1;
      } catch (error) {
        this.logger.warn(
          `Could not delete idle guest ${user.id}: ${describeError(error)}`,
        );
      }
    }
    if (deleted > 0) {
      this.logger.log(
        `Deleted ${deleted} demo guest account(s) idle for too long`,
      );
    }
    return deleted;
  }

  /**
   * The account of a trial that is over. Answers whether nothing of it is left;
   * an account that is more than a guest's stays, and counts as done.
   */
  async deleteAfterTrial(userId: string, now = new Date()): Promise<boolean> {
    const user = await this.users.findOne({ where: { id: userId } });
    if (!user) return true;
    const guest =
      isGuest(user) &&
      (await this.bindings.exists({
        where: {
          principalType: 'user',
          principalRef: userId,
          role: IAM_ROLE.SANDBOX,
        },
      }));
    if (!guest) {
      this.logger.log(`Account ${userId} is not a guest's and is kept`);
      return true;
    }
    try {
      await this.delete(user, now);
      return true;
    } catch (error) {
      this.logger.warn(
        `Could not delete guest ${userId}, trying again: ${describeError(error)}`,
      );
      return false;
    }
  }

  /**
   * Shut first, then taken apart, and the row last: whatever fails in between
   * leaves an account that can do nothing and is found again by the next pass.
   */
  private async delete(user: UserEntity, now: Date): Promise<void> {
    await this.users.update(
      { id: user.id },
      { blockedAt: now, blockedReason: 'Trial over' },
    );
    await this.revokeKeys(user.id);
    if (user.oidcSub) {
      await this.removed.upsert(
        { idpUserHash: identityHash(user.oidcSub), removedAt: now },
        ['idpUserHash'],
      );
      await this.directory.deleteUser(user.oidcSub).catch((error: unknown) => {
        if (!(error instanceof NotFoundException)) throw error;
      });
    }
    await this.projects.removePersonal(user.id);
    await this.eraser.erasePerson({ id: user.id, email: user.email });
    await this.users.delete({ id: user.id });
    await this.userManagement.detachRoleBindings({
      id: user.id,
      email: user.email,
    });
    await this.trials.detachUser(user.id);
  }
}

function isGuest(user: UserEntity): boolean {
  return !user.isAdmin && user.kind !== USER_KIND.VISITOR;
}
