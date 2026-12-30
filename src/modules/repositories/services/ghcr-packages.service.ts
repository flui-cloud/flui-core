import {
  Injectable,
  Logger,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
} from '@nestjs/common';
import { Octokit } from '@octokit/rest';
import {
  GithubCredential,
  githubCredentialRejected,
} from '../../git/utils/github-credential-rejected';
import { GitHubTokenResolverService } from './github-token-resolver.service';
import { GithubAppUserAuthService } from './github-app-user-auth.service';

export interface GhcrPackageVersion {
  versionId: number;
  digest: string;
  tags: string[];
  createdAt: string;
  updatedAt: string;
  htmlUrl: string;
}

@Injectable()
export class GhcrPackagesService {
  private readonly logger = new Logger(GhcrPackagesService.name);
  private readonly ownerTypeCache = new Map<string, 'User' | 'Organization'>();

  constructor(
    private readonly tokenResolver: GitHubTokenResolverService,
    private readonly userAuth: GithubAppUserAuthService,
  ) {}

  /**
   * GHCR container-package endpoints require a classic PAT with read:packages
   * (or write/delete) — GitHub App installation tokens and U2S tokens cannot
   * read user/org-owned container packages. Prefer the stored GHCR PAT when
   * present, falling back to the resolver token (works only for legacy
   * same-owner setups).
   */
  private async getOctokitForGhcr(
    userId: string,
    owner: string,
  ): Promise<{ octokit: Octokit; credential: GithubCredential }> {
    const pat = await this.userAuth.getDecryptedGhcrPat(userId);
    if (pat) {
      return {
        octokit: new Octokit({ auth: pat }),
        credential: 'packages-token',
      };
    }
    return {
      octokit: await this.tokenResolver.getOctokit(userId, owner),
      credential: (await this.tokenResolver.isAppMode())
        ? 'github-app'
        : 'github-account',
    };
  }

  /**
   * The first of these tags the package still holds, or null when it holds
   * none of them or is gone. The caller says which tags are acceptable: what
   * the package lists first may come from any branch of the repository.
   */
  async firstAvailableTag(
    userId: string,
    owner: string,
    packageName: string,
    tags: string[],
  ): Promise<string | null> {
    if (tags.length === 0) return null;
    try {
      const versions = await this.listVersions(userId, owner, packageName);
      const held = new Set(versions.flatMap((v) => v.tags));
      return tags.find((tag) => held.has(tag)) ?? null;
    } catch (err) {
      if (err instanceof NotFoundException) {
        this.logger.warn(`Package ${owner}/${packageName} not found on GHCR`);
        return null;
      }
      throw err;
    }
  }

  async listVersions(
    userId: string,
    owner: string,
    packageName: string,
  ): Promise<GhcrPackageVersion[]> {
    const { octokit, credential } = await this.getOctokitForGhcr(userId, owner);
    const ownerType = await this.resolveOwnerType(octokit, owner);

    try {
      const method =
        ownerType === 'Organization'
          ? octokit.packages.getAllPackageVersionsForPackageOwnedByOrg
          : octokit.packages.getAllPackageVersionsForPackageOwnedByUser;

      const params = {
        package_type: 'container' as const,
        package_name: packageName,
        ...(ownerType === 'Organization'
          ? { org: owner }
          : { username: owner }),
        per_page: 100,
      };

      const versions = await octokit.paginate(method, params);

      return versions.map((v: any) => ({
        versionId: v.id,
        digest: v.name,
        tags: v.metadata?.container?.tags ?? [],
        createdAt: v.created_at,
        updatedAt: v.updated_at,
        htmlUrl: v.html_url ?? '',
      }));
    } catch (err) {
      this.mapGithubError(
        err,
        `list versions for ${owner}/${packageName}`,
        credential,
      );
    }
  }

  async deleteVersion(
    userId: string,
    owner: string,
    packageName: string,
    versionId: number,
  ): Promise<void> {
    const { octokit, credential } = await this.getOctokitForGhcr(userId, owner);
    const ownerType = await this.resolveOwnerType(octokit, owner);

    try {
      if (ownerType === 'Organization') {
        await octokit.packages.deletePackageVersionForOrg({
          package_type: 'container',
          package_name: packageName,
          org: owner,
          package_version_id: versionId,
        });
      } else {
        await octokit.packages.deletePackageVersionForUser({
          package_type: 'container',
          package_name: packageName,
          username: owner,
          package_version_id: versionId,
        });
      }

      this.logger.log(
        `Deleted GHCR version ${versionId} for ${owner}/${packageName}`,
      );
    } catch (err) {
      this.mapGithubError(
        err,
        `delete version ${versionId} for ${owner}/${packageName}`,
        credential,
      );
    }
  }

  private async resolveOwnerType(
    octokit: Octokit,
    owner: string,
  ): Promise<'User' | 'Organization'> {
    const cached = this.ownerTypeCache.get(owner.toLowerCase());
    if (cached) return cached;

    try {
      const { data } = await octokit.users.getByUsername({ username: owner });
      const type = data.type as 'User' | 'Organization';
      this.ownerTypeCache.set(owner.toLowerCase(), type);
      return type;
    } catch {
      // Default to User if lookup fails
      return 'User';
    }
  }

  private mapGithubError(
    err: any,
    context: string,
    credential: GithubCredential,
  ): never {
    const status = err.status ?? err.response?.status;
    const message = err.message ?? 'Unknown GitHub API error';

    switch (status) {
      case 404:
        throw new NotFoundException(`Package not found on GHCR: ${context}`);
      case 403: {
        const isDelete = context.startsWith('delete ');
        const required = isDelete
          ? 'read:packages + delete:packages'
          : 'read:packages + write:packages';
        throw new ForbiddenException(
          `Insufficient permissions for ${context}. The GitHub token Flui uses for packages must be a classic personal access token with the ${required} scopes. Replace it on the Repositories page of the dashboard.`,
        );
      }
      case 401:
        throw githubCredentialRejected(credential);
      case 422:
        throw new BadRequestException(`${context}: ${message}`);
      default:
        this.logger.error(
          `GitHub API error during ${context}: ${status} ${message}`,
        );
        throw err;
    }
  }
}
