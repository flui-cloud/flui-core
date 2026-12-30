import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { publicApiBaseUrl } from '../../config/public-urls';
import { ApplicationAccessService } from '../applications/services/application-access.service';
import { ApiKeyEntity } from '../auth/entities/api-key.entity';
import { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { ApiKeyService } from '../auth/services/api-key.service';
import { closeSocketsOfKey } from '../auth/utils/key-sockets.util';
import { IAM_PERMISSION } from '../iam/constants/iam-permissions';
import { MCP_SCOPE } from '../mcp/constants/mcp-scopes';
import { WorkspaceProjectEntity } from './entities/workspace-project.entity';
import { WorkspaceEntity } from './entities/workspace.entity';
import { WorkspaceRuntimeService } from './workspace-runtime.service';

const SCOPES = [MCP_SCOPE.APP_READ, MCP_SCOPE.OBS_READ, MCP_SCOPE.APP_WRITE];

/** Shell quoting for a value that goes in a file the shell reads. */
const quoted = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/**
 * How the programs in a Workspace reach Flui: a key of its own that covers the
 * projects its owner chose and asks before it changes anything. A new secret at
 * every start, kept on the Workspace's private volume and nowhere else, and
 * worth nothing once the Workspace stops. No project, no key.
 */
@Injectable()
export class WorkspaceKeyService {
  constructor(
    @InjectRepository(WorkspaceProjectEntity)
    private readonly links: Repository<WorkspaceProjectEntity>,
    @InjectRepository(WorkspaceEntity)
    private readonly workspaces: Repository<WorkspaceEntity>,
    @InjectRepository(ApiKeyEntity)
    private readonly keyRows: Repository<ApiKeyEntity>,
    private readonly keys: ApiKeyService,
    private readonly access: ApplicationAccessService,
    private readonly runtime: WorkspaceRuntimeService,
    private readonly config: ConfigService,
  ) {}

  /** Asked again each time: a project its owner no longer reaches is left out. */
  async handOver(
    workspace: WorkspaceEntity,
    owner: AuthenticatedUser,
  ): Promise<void> {
    const projectIds = await this.reachable(workspace.id, owner);
    if (!projectIds.length) {
      await this.takeBack(workspace);
      await this.runtime.run(workspace, ['workspace-flui', 'forget']);
      return;
    }
    const keyId = await this.keyFor(workspace, owner, projectIds);
    const secret = await this.keys.arm(keyId);
    if (!secret) return;
    // Projects taken away while it was being armed do not stay in it.
    await this.narrow(workspace, owner);
    const url = publicApiBaseUrl((name) => this.config.get<string>(name));
    await this.runtime.run(
      workspace,
      ['workspace-flui', 'remember'],
      `export FLUI_API_URL=${quoted(url)}\nexport FLUI_API_KEY=${quoted(secret)}\n`,
    );
  }

  /** A start under way may have read the projects before they changed. */
  async narrow(
    workspace: WorkspaceEntity,
    owner: AuthenticatedUser,
  ): Promise<void> {
    if (!workspace.keyId) return;
    const projectIds = await this.reachable(workspace.id, owner);
    if (projectIds.length) await this.keyFor(workspace, owner, projectIds);
    else await this.takeBack(workspace);
  }

  async takeBack(workspace: Pick<WorkspaceEntity, 'keyId'>): Promise<void> {
    if (workspace.keyId) await this.keys.disarm(workspace.keyId);
  }

  async revoke(
    workspace: Pick<WorkspaceEntity, 'keyId' | 'ownerUserId'>,
  ): Promise<void> {
    if (!workspace.keyId) return;
    await this.keyRows.update({ id: workspace.keyId }, { revoked: true });
    closeSocketsOfKey(workspace.keyId);
  }

  private async reachable(
    workspaceId: string,
    owner: AuthenticatedUser,
  ): Promise<string[]> {
    const linked = await this.links.findBy({ workspaceId });
    const kept: string[] = [];
    for (const { projectId } of linked) {
      const mayRead = await this.access.canInWholeProject(
        owner,
        IAM_PERMISSION.APP_READ,
        projectId,
      );
      if (mayRead) kept.push(projectId);
    }
    return kept;
  }

  private async keyFor(
    workspace: WorkspaceEntity,
    owner: AuthenticatedUser,
    projectIds: string[],
  ): Promise<string> {
    const name = `Workspace ${workspace.name}`.slice(0, 100);
    if (workspace.keyId) {
      const { affected } = await this.keyRows.update(
        { id: workspace.keyId, revoked: false },
        { name, projectIds, applicationIds: null, scopes: [...SCOPES] },
      );
      if (affected) {
        closeSocketsOfKey(workspace.keyId);
        return workspace.keyId;
      }
    }
    const before =
      workspace.keyId &&
      (await this.keyRows.findOneBy({ id: workspace.keyId }));
    const { entity } = await this.keys.generateApiKey(
      name,
      owner.userId,
      (before && before.expiresAt) || undefined,
      [...SCOPES],
      [],
      projectIds,
      (before && before.temporaryInstancesOnly) || undefined,
    );
    await this.keys.disarm(entity.id);
    await this.workspaces.update({ id: workspace.id }, { keyId: entity.id });
    workspace.keyId = entity.id;
    return entity.id;
  }
}
