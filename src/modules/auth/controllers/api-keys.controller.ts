import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  Inject,
  NotFoundException,
  Param,
  Patch,
  Post,
  Request,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiBody,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { JwtAuthGuard } from '../guards/jwt-auth.guard';
import { LentKeyGuard } from '../guards/lent-key.guard';
import { AuthenticatedUser } from '../interfaces/authenticated-user.interface';
import { ApiKeyService } from '../services/api-key.service';
import {
  CURRENT_API_KEY_ID,
  RequestWithApiKey,
} from '../strategies/api-key.strategy';
import {
  SCOPE_REQUIRES_PERMISSION,
  isGrantableScope,
  orderScopes,
} from '../constants/api-key-scopes';
import {
  PERMISSION_GROUPS,
  expandPermissionGroups,
  groupsForScopes,
  isPermissionGroup,
  ungroupedScopes,
} from '../constants/api-key-groups';
import {
  POLICY_ENGINE,
  PolicyEngine,
} from '../../iam/interfaces/policy-engine.interface';
import {
  IamPrincipal,
  PrincipalAccess,
  principalFromUser,
} from '../../iam/interfaces/iam.types';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { UserEntity } from '../entities/user.entity';
import {
  loadVisitorConfig,
  visitorExpiry,
} from '../../sandbox/visitors/visitor.config';
import { CreateApiKeyDto } from '../dto/create-api-key.dto';
import { UpdateApiKeyApplicationsDto } from '../dto/update-api-key-applications.dto';
import { UpdateApiKeyProjectsDto } from '../dto/update-api-key-projects.dto';
import { UpdateApiKeyScopesDto } from '../dto/update-api-key-scopes.dto';
import { UpdateApiKeyTemporaryInstancesDto } from '../dto/update-api-key-temporary-instances.dto';
import {
  AppScopedCredential,
  mcpScopesOf,
  outreachesLimits,
} from '../utils/credential-ceiling.util';
import { ActionCycle } from '../../action-cycle/action-cycle.decorator';
import {
  ApiKeyResponseDto,
  CreateApiKeyResultDto,
  PermissionGroupDto,
} from '../dto/api-key-response.dto';

@ApiTags('auth')
@Controller('auth')
export class ApiKeysController {
  constructor(
    private readonly apiKeyService: ApiKeyService,
    @Inject(POLICY_ENGINE) private readonly policy: PolicyEngine,
    @InjectRepository(UserEntity)
    private readonly users: Repository<UserEntity>,
  ) {}

  @Post('api-keys')
  @UseGuards(JwtAuthGuard, LentKeyGuard)
  @HttpCode(HttpStatus.CREATED)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Create a new API key (OIDC mode only)' })
  @ApiBody({ type: CreateApiKeyDto })
  @ApiResponse({ status: 201, type: CreateApiKeyResultDto })
  @ApiResponse({ status: 501, description: 'Not supported in this auth mode' })
  async createApiKey(
    @Request() req: { user: AuthenticatedUser } & RequestWithApiKey,
    @Body() dto: CreateApiKeyDto,
  ): Promise<CreateApiKeyResultDto> {
    if (process.env.AUTH_MODE !== 'oidc') {
      throw new HttpException(
        'API keys are only supported in OIDC auth mode.',
        HttpStatus.NOT_IMPLEMENTED,
      );
    }
    const access = await this.policy.resolveAccess(this.principalOf(req.user));
    if (access.isVisitor && dto.unscoped) {
      throw new ForbiddenException(
        'A visitor cannot issue an `unscoped` key: name the groups it may use instead.',
      );
    }
    const scopes = await this.grantableOrThrow(
      req.user,
      dto.scopes,
      dto.groups,
      dto.unscoped,
    );
    this.withinLimitsOrThrow(req.user, dto);
    let expiresAt = dto.expiresAt ? new Date(dto.expiresAt) : undefined;
    if (access.isVisitor) {
      const until = await this.visitorUntil(req.user.userId);
      if (!expiresAt || expiresAt > until) expiresAt = until;
    }
    const issuedBy = req[CURRENT_API_KEY_ID];
    if (issuedBy) {
      const until = (await this.apiKeyService.findById(issuedBy))?.expiresAt;
      if (until && (!expiresAt || expiresAt > until)) expiresAt = until;
    }
    const { entity, plaintext } = await this.apiKeyService.generateApiKey(
      dto.name,
      req.user.userId,
      expiresAt,
      scopes,
      dto.applicationIds,
      dto.projectIds,
      dto.temporaryInstancesOnly,
    );
    return { ...this.describeKey(entity), key: plaintext };
  }

  /** A visitor's key ends with the visitor: no later than its own last day. */
  private async visitorUntil(userId: string): Promise<Date> {
    const config = loadVisitorConfig();
    const user = await this.users.findOne({
      where: { id: userId },
      select: { id: true, createdAt: true },
    });
    return visitorExpiry(user?.createdAt ?? new Date(), config);
  }

  /**
   * The taxonomy, annotated for whoever is asking.
   *
   * A panel cannot offer a group without its name, its one sentence, and
   * whether this person may hand it on — and computing "may hand it on" in the
   * panel would be a second copy of the ceiling, which is how the two drift.
   */
  @Get('api-key-groups')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Permission groups an API key can be issued for',
    description:
      'Areas × depth. `grantable` is resolved against the caller: a group they ' +
      'do not fully hold is refused whole at issue time, never trimmed. ' +
      '`blockedScopes` names which scopes made it so.',
  })
  @ApiResponse({ status: 200, type: [PermissionGroupDto] })
  async listPermissionGroups(
    @Request() req: { user: AuthenticatedUser },
  ): Promise<PermissionGroupDto[]> {
    const access = await this.policy.resolveAccess(this.principalOf(req.user));
    return PERMISSION_GROUPS.map((group) => {
      // Both halves of the ceiling, kept apart rather than `&&`-ed away. The
      // union is what stopped the group, and it is the same set the refusal at
      // minting time names — except that a switch shown disabled never reaches
      // minting time, so this was the one reading of it nobody could get.
      const blocked = [
        ...new Set([
          ...this.beyondCredential(req.user.scopes, group.scopes),
          ...this.beyondPermissions(access, group.scopes),
        ]),
      ];
      return {
        key: group.key,
        area: group.area,
        depth: group.depth,
        label: group.label,
        summary: group.summary,
        scopes: [...group.scopes],
        grantable: blocked.length === 0,
        blockedScopes: orderScopes(blocked),
      };
    });
  }

  private principalOf(user: AuthenticatedUser): IamPrincipal {
    return principalFromUser(user);
  }

  /** Scopes the credential making the request does not itself carry. */
  private beyondCredential(
    heldByCredential: string[] | undefined,
    requested: readonly string[],
  ): string[] {
    if (!heldByCredential?.length) return [];
    return requested.filter((s) => !heldByCredential.includes(s));
  }

  /** Scopes whose governing permission the issuer does not hold. */
  private beyondPermissions(
    access: PrincipalAccess,
    requested: readonly string[],
  ): string[] {
    return requested.filter(
      (s) =>
        !this.policy.can(
          access,
          SCOPE_REQUIRES_PERMISSION[
            s as keyof typeof SCOPE_REQUIRES_PERMISSION
          ],
        ),
    );
  }

  private describeKey(
    entity: {
      id: string;
      name: string;
      revoked: boolean;
      createdAt: Date;
      expiresAt?: Date | null;
      scopes?: string[] | null;
      lastUsedAt?: Date | null;
      skillVersion?: string | null;
      applicationIds?: string[] | null;
      projectIds?: string[] | null;
      temporaryInstancesOnly?: boolean | null;
    },
    currentKeyId?: string,
  ): ApiKeyResponseDto {
    const scopes = entity.scopes ?? null;
    return {
      id: entity.id,
      name: entity.name,
      revoked: entity.revoked,
      createdAt: entity.createdAt,
      expiresAt: entity.expiresAt ?? null,
      lastUsedAt: entity.lastUsedAt ?? null,
      skillVersion: entity.skillVersion ?? null,
      scopes,
      groups: scopes ? groupsForScopes(scopes) : null,
      ungroupedScopes: scopes ? ungroupedScopes(scopes) : null,
      applicationIds: entity.applicationIds ?? null,
      projectIds: entity.projectIds ?? null,
      temporaryInstancesOnly: !!entity.temporaryInstancesOnly,
      // A freshly minted key is never the one that minted it.
      current: !!currentKeyId && entity.id === currentKeyId,
    };
  }

  /**
   * A key is never worth more than whoever asked for it.
   *
   * Two ceilings, both refusing rather than trimming: the scope must map to a
   * permission the issuer holds, and — when the issuer is itself holding a
   * scoped credential — it must already be among that credential's scopes, so
   * a limited key cannot mint an unlimited one.
   *
   * Groups are asked for here rather than checked as a unit of their own: they
   * expand to scopes and meet the same two ceilings, so a group can never open
   * a door its scopes do not. What the group adds is the refusal — it names
   * which switch was too big, and the whole request fails, so nobody walks away
   * with a credential quietly smaller than the one they consented to.
   *
   * And the widest key of all is no longer the one nobody asked for. Saying
   * nothing used to mint the issuer's full weight; now it is refused, and the
   * full weight has to be named.
   */
  private async grantableOrThrow(
    issuer: AuthenticatedUser,
    requestedScopes: string[] | undefined,
    requestedGroups: string[] | undefined,
    unscoped: boolean | undefined,
  ): Promise<string[] | undefined> {
    const named = !!requestedScopes?.length || !!requestedGroups?.length;
    if (unscoped && named) {
      throw new BadRequestException(
        'A key is either unscoped or scoped, not both: drop `unscoped` to keep ' +
          'the scopes and groups you named, or drop them to issue an unscoped key.',
      );
    }
    if (!named) {
      // The one refusal in this file that is not about a ceiling. It is about
      // consent: the widest credential on the instance must be asked for.
      if (!unscoped) {
        throw new BadRequestException(
          'Say what this key may do: name `groups` (or `scopes`) for a limited ' +
            'key, or pass `unscoped: true` for one that carries your full ' +
            'weight. An empty request used to mean the second, silently.',
        );
      }
      if (mcpScopesOf(issuer).length) {
        throw new ForbiddenException(
          'The credential making this request is limited to some permissions, so ' +
            'it cannot issue an `unscoped` key: name the groups it may use instead.',
        );
      }
      return undefined;
    }

    const unknownGroups = (requestedGroups ?? []).filter(
      (g) => !isPermissionGroup(g),
    );
    if (unknownGroups.length) {
      throw new BadRequestException(
        `Unknown group(s): ${unknownGroups.join(', ')}`,
      );
    }

    const { scopes: fromGroups, askedBy } = expandPermissionGroups(
      requestedGroups ?? [],
    );
    const union = [...new Set([...(requestedScopes ?? []), ...fromGroups])];
    // Belt and braces: an empty grant reaching `generateApiKey` is stored as
    // `scopes: null`, which is the unscoped key. Nothing can produce it today
    // — every group names scopes — but the failure would be silent and wide.
    if (!union.length) {
      throw new BadRequestException(
        'That request names nothing this instance can grant.',
      );
    }

    const unknown = union.filter((s) => !isGrantableScope(s));
    if (unknown.length) {
      throw new BadRequestException(`Unknown scope(s): ${unknown.join(', ')}`);
    }

    const requested = orderScopes(union);
    // Which group asked for it, when one did: a refusal naming only the scope
    // leaves a person guessing which switch to leave off.
    const blame = (scopes: string[]) =>
      scopes
        .map((s) => {
          const group = askedBy.get(s as (typeof fromGroups)[number]);
          return group ? `${s} (from group ${group})` : s;
        })
        .join(', ');

    const beyond = this.beyondCredential(issuer.scopes, requested);
    if (beyond.length) {
      throw new ForbiddenException(
        `The credential making this request does not carry: ${blame(beyond)}`,
      );
    }

    const access = await this.policy.resolveAccess(this.principalOf(issuer));
    const refused = this.beyondPermissions(access, requested);
    if (refused.length) {
      throw new ForbiddenException(
        `You cannot grant what you do not hold: ${blame(refused)}`,
      );
    }

    return requested;
  }

  private withinLimitsOrThrow(
    issuer: AuthenticatedUser,
    key: AppScopedCredential,
  ): void {
    if (!outreachesLimits(issuer, key)) return;
    if (issuer.temporaryInstancesOnly && !key.temporaryInstancesOnly) {
      throw new ForbiddenException(
        'The credential making this request works only on temporary instances. ' +
          'The key has to say the same: `temporaryInstancesOnly: true`.',
      );
    }
    throw new ForbiddenException(
      'The credential making this request is limited to some projects or ' +
        'applications. The key has to name some of those, and no others.',
    );
  }

  /**
   * Refuses a change that takes a key past the one asking. An agent's request
   * is not measured here: a person has already answered it.
   */
  private limitsOf(
    issuer: AuthenticatedUser,
  ): (key: AppScopedCredential) => void {
    if (mcpScopesOf(issuer).length) return () => undefined;
    return (key) => this.withinLimitsOrThrow(issuer, key);
  }

  /** Unlike a change of its limits, nobody is asked before a key is revoked. */
  private mayRevokeOrThrow(
    issuer: AuthenticatedUser,
    key: AppScopedCredential,
  ): void {
    if (mcpScopesOf(issuer).length) {
      throw new ForbiddenException(
        'A key made for an agent can revoke only itself. Sign in, or use a key of your own, to revoke another.',
      );
    }
    if (!outreachesLimits(issuer, key)) return;
    throw new ForbiddenException(
      'The credential making this request is limited to some projects or applications, or to temporary instances. It can revoke only itself and keys within its own limits.',
    );
  }

  @Get('api-keys')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'List API keys for the authenticated user' })
  @ApiResponse({ status: 200, type: [ApiKeyResponseDto] })
  async listApiKeys(
    @Request() req: { user: AuthenticatedUser } & RequestWithApiKey,
  ): Promise<ApiKeyResponseDto[]> {
    const keys = await this.apiKeyService.listForUser(req.user.userId);
    // Which of these is the one in the caller's hand. Nothing else on this
    // instance can answer it: the row is identified by a digest, so the name is
    // all a client has, and after `/sandbox/resume` two rows share a tenancy.
    // The generic warning shown on every row is therefore false on some of them.
    const current = req[CURRENT_API_KEY_ID];
    return keys.map((k) => this.describeKey(k, current));
  }

  @Delete('api-keys/:id')
  @UseGuards(JwtAuthGuard, LentKeyGuard)
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Revoke an API key' })
  @ApiParam({ name: 'id' })
  @ApiOkResponse({ description: '{ success: true }' })
  async revokeApiKey(
    @Param('id') id: string,
    @Request() req: { user: AuthenticatedUser } & RequestWithApiKey,
  ): Promise<{ success: boolean }> {
    if (id !== req[CURRENT_API_KEY_ID]) {
      const key = await this.apiKeyService.findOwned(id, req.user.userId);
      if (key) this.mayRevokeOrThrow(req.user, key);
    }
    const revoked = await this.apiKeyService.revokeById(id, req.user.userId);
    if (!revoked) {
      throw new NotFoundException(`API key ${id} not found`);
    }
    return { success: true };
  }

  @Patch('api-keys/:id/applications')
  @UseGuards(JwtAuthGuard, LentKeyGuard)
  @ActionCycle({
    action: 'PATCH /auth/api-keys/:id/applications',
    bind: ['id'],
    outcome: 'returned',
    sentence: 'change which applications API key {id} may act on',
    consequence:
      'Whatever holds the key keeps working, now against the new list, until you change it again in Settings.',
    clause: (body) =>
      listClause(
        (body as UpdateApiKeyApplicationsDto)?.applicationIds,
        'application',
      ),
  })
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Change which applications a key may act on, without reissuing it',
    description:
      "Replaces the key's application list wholesale — send the complete set " +
      'you want it to hold, not just the ones being added. Omit ' +
      '`applicationIds` (or send an empty array) to lift the restriction. The ' +
      'key itself does not change: whatever already holds it keeps working, ' +
      'now against the new list.',
  })
  @ApiParam({ name: 'id' })
  @ApiBody({ type: UpdateApiKeyApplicationsDto })
  @ApiResponse({ status: 200, type: ApiKeyResponseDto })
  async updateApiKeyApplications(
    @Param('id') id: string,
    @Body() dto: UpdateApiKeyApplicationsDto,
    @Request() req: { user: AuthenticatedUser },
  ): Promise<ApiKeyResponseDto> {
    const entity = await this.apiKeyService.updateLimits(
      id,
      req.user.userId,
      { applicationIds: dto.applicationIds ?? null },
      this.limitsOf(req.user),
    );
    if (!entity) {
      throw new NotFoundException(`API key ${id} not found`);
    }
    return this.describeKey(entity);
  }

  @Patch('api-keys/:id/projects')
  @UseGuards(JwtAuthGuard, LentKeyGuard)
  @ActionCycle({
    action: 'PATCH /auth/api-keys/:id/projects',
    bind: ['id'],
    outcome: 'returned',
    sentence: 'change which projects API key {id} may act on',
    consequence:
      'Whatever holds the key keeps working, now against the new list, until you change it again in Settings.',
    clause: (body) =>
      listClause((body as UpdateApiKeyProjectsDto)?.projectIds, 'project'),
  })
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Change which projects a key may act on, without reissuing it',
    description:
      "Replaces the key's project list wholesale — send the complete set you " +
      'want it to hold, not just the ones being added. Omit `projectIds` (or ' +
      'send an empty array) to lift the restriction. Independent of the ' +
      'application list on the same key: an application counts as covered ' +
      'the moment either list reaches it, and an app added to a granted ' +
      'project later is covered on its next request — nothing to reissue.',
  })
  @ApiParam({ name: 'id' })
  @ApiBody({ type: UpdateApiKeyProjectsDto })
  @ApiResponse({ status: 200, type: ApiKeyResponseDto })
  async updateApiKeyProjects(
    @Param('id') id: string,
    @Body() dto: UpdateApiKeyProjectsDto,
    @Request() req: { user: AuthenticatedUser },
  ): Promise<ApiKeyResponseDto> {
    const entity = await this.apiKeyService.updateLimits(
      id,
      req.user.userId,
      { projectIds: dto.projectIds ?? null },
      this.limitsOf(req.user),
    );
    if (!entity) {
      throw new NotFoundException(`API key ${id} not found`);
    }
    return this.describeKey(entity);
  }

  @Patch('api-keys/:id/temporary-instances')
  @UseGuards(JwtAuthGuard, LentKeyGuard)
  @ActionCycle({
    action: 'PATCH /auth/api-keys/:id/temporary-instances',
    bind: ['id'],
    outcome: 'returned',
    sentence: 'change whether API key {id} works only on temporary instances',
    consequence:
      'Whatever holds the key keeps working, now within the new limit, until you change it again in Settings.',
    clause: (body) =>
      (body as UpdateApiKeyTemporaryInstancesDto)?.temporaryInstancesOnly
        ? 'limit it to temporary instances'
        : 'lift the limit, so it can change permanent applications too',
  })
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Limit a key to temporary instances, or lift that limit',
    description:
      'A limited key creates, updates and removes temporary instances and what ' +
      'they run, in the projects it reaches, and only reads everything else. ' +
      'The key itself and its lists of projects and applications do not ' +
      'change. A key with this limit cannot lift it, from itself or another.',
  })
  @ApiParam({ name: 'id' })
  @ApiBody({ type: UpdateApiKeyTemporaryInstancesDto })
  @ApiResponse({ status: 200, type: ApiKeyResponseDto })
  async updateApiKeyTemporaryInstances(
    @Param('id') id: string,
    @Body() dto: UpdateApiKeyTemporaryInstancesDto,
    @Request() req: { user: AuthenticatedUser },
  ): Promise<ApiKeyResponseDto> {
    const entity = await this.apiKeyService.updateLimits(
      id,
      req.user.userId,
      { temporaryInstancesOnly: dto.temporaryInstancesOnly },
      this.limitsOf(req.user),
    );
    if (!entity) {
      throw new NotFoundException(`API key ${id} not found`);
    }
    return this.describeKey(entity);
  }

  @Patch('api-keys/:id/scopes')
  @UseGuards(JwtAuthGuard, LentKeyGuard)
  @ActionCycle({
    action: 'PATCH /auth/api-keys/:id/scopes',
    bind: ['id'],
    outcome: 'returned',
    sentence: 'change what API key {id} may do',
    consequence:
      'Whatever holds the key can then use the tools those scopes open, on everything the key reaches, until you take them back in Settings. An agent reconnects to see them.',
    clause: (body) => {
      const dto = body as UpdateApiKeyScopesDto;
      const why = dto?.reason?.trim()
        ? ` (asked because: ${dto.reason.trim()})`
        : '';
      if (dto?.add?.length) return `add ${dto.add.join(', ')}${why}`;
      if (dto?.scopes?.length)
        return `set it to ${dto.scopes.join(', ')}${why}`;
      return undefined;
    },
  })
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Change what a key may do, without reissuing it',
    description:
      'Send `scopes` (the complete new list) or `add` (scopes to add). The key ' +
      'itself does not change; an agent holding it reconnects to see the tools ' +
      'it now has. A scope is granted only if you hold the permission it needs. ' +
      'An agent asking this for its own key waits for a person to allow it, ' +
      'every time.',
  })
  @ApiParam({ name: 'id' })
  @ApiBody({ type: UpdateApiKeyScopesDto })
  @ApiResponse({ status: 200, type: ApiKeyResponseDto })
  async updateApiKeyScopes(
    @Param('id') id: string,
    @Body() dto: UpdateApiKeyScopesDto,
    @Request() req: { user: AuthenticatedUser },
  ): Promise<ApiKeyResponseDto> {
    const replace = dto.scopes?.length ? dto.scopes : undefined;
    const add = dto.add?.length ? dto.add : undefined;
    if (!replace === !add) {
      throw new BadRequestException(
        'Send either `scopes` (the complete new list) or `add`, not both and not neither.',
      );
    }
    const key = await this.apiKeyService.findOwned(id, req.user.userId);
    if (!key) {
      throw new NotFoundException(`API key ${id} not found`);
    }
    this.limitsOf(req.user)(key);
    if (add && !key.scopes?.length) {
      throw new BadRequestException(
        'This key is unscoped: it already carries everything you can do.',
      );
    }
    const asked = replace ?? add ?? [];
    const unknown = asked.filter((s) => !isGrantableScope(s));
    if (unknown.length) {
      throw new BadRequestException(`Unknown scope(s): ${unknown.join(', ')}`);
    }
    const next = orderScopes([
      ...new Set(replace ?? [...(key.scopes ?? []), ...(add ?? [])]),
    ]);
    // The ceiling is the owner's permissions, not the calling credential: an
    // agent reaching this has waited for its owner to allow this exact change.
    const access = await this.policy.resolveAccess(this.principalOf(req.user));
    const refused = this.beyondPermissions(access, next);
    if (refused.length) {
      throw new ForbiddenException(
        `You cannot grant what you do not hold: ${refused.join(', ')}`,
      );
    }
    const entity = await this.apiKeyService.updateScopes(
      id,
      req.user.userId,
      next,
    );
    if (!entity) {
      throw new NotFoundException(`API key ${id} not found`);
    }
    return this.describeKey(entity);
  }
}

/** "2 projects (id, id)", or the restriction being lifted. */
function listClause(ids: string[] | undefined, noun: string): string {
  if (!ids?.length) return `lift the ${noun} restriction`;
  return `${ids.length} ${noun}${ids.length === 1 ? '' : 's'} (${ids.join(', ')})`;
}
