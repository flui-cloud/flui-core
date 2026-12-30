import { HttpException, Injectable } from '@nestjs/common';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { GitBuildSourceConfig } from '../../applications/interfaces/source-config.interface';
import {
  RepositoriesRepository,
  ownsRepository,
} from '../../repositories/repositories/repositories.repository';
import { GitHubTokenResolverService } from '../../repositories/services/github-token-resolver.service';
import { githubFailure } from '../../repositories/utils/github-failure';
import { fullNameOfClone, sameRepository } from '../core/stack-manifest.core';
import type { CopyRefusal, StackSnapshot } from '../core/stack-snapshot.core';
import { StackCopyReader } from './stack-copy-reader.service';

export interface CloneAccess {
  refused: CopyRefusal[];
  /** By application of the original, the asker's own connection to its repository. */
  connections: Map<string, string>;
}

/**
 * A permanent copy belongs to whoever asks for it, so it is built with the
 * GitHub access of that person and never with that of the original's owner.
 */
@Injectable()
export class CloneAccessService {
  constructor(
    private readonly reader: StackCopyReader,
    private readonly repositories: RepositoriesRepository,
    private readonly github: GitHubTokenResolverService,
  ) {}

  async check(userId: string, snapshot: StackSnapshot): Promise<CloneAccess> {
    const apps = await this.reader.applications(
      snapshot.components.map((c) => c.applicationId),
    );
    const access: CloneAccess = { refused: [], connections: new Map() };
    const asked = new Map<string, Promise<string | null>>();
    for (const { applicationId, label } of snapshot.components) {
      const app = apps.find((a) => a.id === applicationId);
      const { repositoryId } = (app?.sourceConfig ??
        {}) as GitBuildSourceConfig;
      if (!repositoryId) continue;
      const refuse = (reason: string) =>
        access.refused.push({ component: label, field: 'repository', reason });
      const fullName = await this.fullNameOf(app);
      if (!fullName) {
        refuse(
          'Flui no longer knows which repository it is built from, so it cannot tell whether you can read it. Connect the repository to the original again, then try again.',
        );
        continue;
      }
      const own = (await this.repositories.findByUserId(userId)).find((r) =>
        sameRepository(r.repositoryFullName, fullName),
      );
      if (!own) {
        refuse(
          `The copy would be yours, and you have not connected the repository ${fullName} to Flui. Connect it with your own GitHub account, then try again.`,
        );
        continue;
      }
      const key = fullName.toLowerCase();
      if (!asked.has(key)) asked.set(key, this.whyUnreadable(userId, fullName));
      const why = await asked.get(key);
      if (why) refuse(why);
      else access.connections.set(applicationId, own.id);
    }
    return access;
  }

  private async fullNameOf(app: ApplicationEntity): Promise<string | null> {
    const { repositoryId, gitUrl } = app.sourceConfig as GitBuildSourceConfig;
    const row = await this.repositories.findById(repositoryId);
    return row && ownsRepository(row, app.userId)
      ? row.repositoryFullName
      : fullNameOfClone(gitUrl);
  }

  /** A connection made once says nothing of what the account can read today. */
  private async whyUnreadable(
    userId: string,
    fullName: string,
  ): Promise<string | null> {
    const [owner, repo] = fullName.split('/');
    try {
      const octokit = await this.github.getOctokit(userId, owner);
      await octokit.repos.get({ owner, repo });
      return null;
    } catch (error) {
      const status =
        error instanceof HttpException
          ? error.getStatus()
          : (error as { status?: number }).status;
      const refused =
        status >= 400 &&
        status < 500 &&
        !githubFailure(error, fullName).waitUntil;
      return refused
        ? `The copy would be yours, and your GitHub account cannot read the repository ${fullName}. Ask for access to it, or connect an account that has it, then try again.`
        : `GitHub did not say whether you can read the repository ${fullName}. Try again in a moment.`;
    }
  }
}
