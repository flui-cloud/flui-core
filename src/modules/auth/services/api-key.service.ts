import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Repository } from 'typeorm';
import * as crypto from 'node:crypto';
import { ApiKeyEntity } from '../entities/api-key.entity';
import {
  API_KEY_PREFIX,
  hasNoSecret,
  hashApiKey,
  storedForm,
  storedForms,
  withoutSecret,
} from '../utils/api-key-hash.util';
import { outreachesLimits } from '../utils/credential-ceiling.util';
import {
  closeSocketsOfKey,
  closeSocketsOfOwner,
} from '../utils/key-sockets.util';
import { MCP_SCOPE } from '../../mcp/constants/mcp-scopes';

/**
 * At most one `lastUsedAt` write per key per minute. **This threshold is the
 * decision, not an implementation detail**: the write sits on the
 * hot path of every authenticated request, so an `UPDATE` per request would
 * make every call to this product pay for a column nobody reads in real time.
 *
 * A minute is also the resolution the column is honest at, and the screen says
 * so — "seen in the last minute" is as precise as this fact ever needs to be.
 */
const TOUCH_INTERVAL_MS = 60_000;

/** Keeps the in-process gate from growing without bound on a busy instance. */
const TOUCH_MEMORY_LIMIT = 5_000;

export type KeyLimits = Pick<
  ApiKeyEntity,
  'applicationIds' | 'projectIds' | 'temporaryInstancesOnly'
>;

@Injectable()
export class ApiKeyService {
  /**
   * The first half of the threshold: when this process last wrote each key.
   *
   * In memory because the cheapest `UPDATE` is the one not sent. The second
   * half is the `WHERE` clause in {@link touch}, which keeps the promise true
   * across replicas — without it, N pods mean N writes a minute per key.
   */
  private readonly touchedAt = new Map<string, number>();

  constructor(
    @InjectRepository(ApiKeyEntity)
    private readonly apiKeyRepo: Repository<ApiKeyEntity>,
  ) {}

  /**
   * Record that this key just authenticated something — at most once a minute.
   *
   * Never awaited by the caller and never allowed to throw: this runs inside
   * authentication, and a database hiccup must cost a missing timestamp, not a
   * refused request.
   */
  touch(id: string): void {
    const now = Date.now();
    const last = this.touchedAt.get(id);
    if (last !== undefined && now - last < TOUCH_INTERVAL_MS) return;
    this.touchedAt.set(id, now);
    if (this.touchedAt.size > TOUCH_MEMORY_LIMIT) {
      for (const [key, at] of this.touchedAt) {
        if (now - at >= TOUCH_INTERVAL_MS) this.touchedAt.delete(key);
      }
    }
    void this.apiKeyRepo
      .createQueryBuilder()
      .update(ApiKeyEntity)
      .set({ lastUsedAt: () => 'now()' })
      .where('id = :id', { id })
      .andWhere(
        `("lastUsedAt" IS NULL OR "lastUsedAt" < now() - interval '1 minute')`,
      )
      .execute()
      .catch(() => undefined);
  }

  async generateApiKey(
    name: string,
    userId: string,
    expiresAt?: Date,
    scopes?: string[],
    applicationIds?: string[],
    projectIds?: string[],
    temporaryInstancesOnly?: boolean,
  ): Promise<{ entity: ApiKeyEntity; plaintext: string }> {
    const key = `${API_KEY_PREFIX}${crypto.randomUUID()}`;
    // The only moment the credential exists outside the caller's hands. It is
    // returned and forgotten; the row keeps the digest, so nothing on this
    // installation can ever hand it back.
    const entity = await this.apiKeyRepo.save({
      keyHash: storedForm(hashApiKey(key), !!temporaryInstancesOnly),
      name,
      revoked: false,
      userId,
      expiresAt: expiresAt ?? null,
      // Null, not an empty array: "nothing was declared" and "declared as
      // nothing" are read differently by the scope resolver.
      //
      // `mcp:onboarding:read` is unioned in whenever a scoped key is minted —
      // an unscoped key already reaches every tool, so it needs nothing added.
      // See the scope's own doc comment in `mcp-scopes.ts` for why this is the
      // one scope granted without being asked for.
      scopes: scopes?.length
        ? [...new Set([...scopes, MCP_SCOPE.ONBOARDING_READ])]
        : null,
      applicationIds: applicationIds?.length ? applicationIds : null,
      projectIds: projectIds?.length ? projectIds : null,
      temporaryInstancesOnly: temporaryInstancesOnly || null,
    });
    return { entity, plaintext: key };
  }

  /**
   * Widen or narrow what a key may act on, in place — the same credential, so
   * nothing holding it has to reconnect. A key belongs to the user who minted
   * it, and only they may change what it can reach.
   *
   * `check` sees every limit as it will be stored, with the row held: two
   * changes sent together, one for each limit, must not each find the other
   * still there and leave the key without either.
   */
  async updateLimits(
    id: string,
    userId: string,
    change: Partial<KeyLimits>,
    check?: (next: KeyLimits) => void,
  ): Promise<ApiKeyEntity | null> {
    let narrowed = false;
    const saved = await this.apiKeyRepo.manager.transaction(async (manager) => {
      const keys = manager.getRepository(ApiKeyEntity);
      const key = await keys.findOne({
        where: { id, userId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!key || key.revoked) return null;
      const next = {
        applicationIds: key.applicationIds,
        projectIds: key.projectIds,
        temporaryInstancesOnly: key.temporaryInstancesOnly,
        ...change,
      };
      check?.(next);
      narrowed = outreachesLimits(next, key);
      key.applicationIds = next.applicationIds?.length
        ? next.applicationIds
        : null;
      key.projectIds = next.projectIds?.length ? next.projectIds : null;
      key.temporaryInstancesOnly = next.temporaryInstancesOnly || null;
      key.keyHash = storedForm(key.keyHash, !!key.temporaryInstancesOnly);
      return keys.save(key);
    });
    if (saved && narrowed) closeSocketsOfKey(id);
    return saved;
  }

  /** The live, owned key, or null. */
  async findOwned(id: string, userId: string): Promise<ApiKeyEntity | null> {
    const key = await this.apiKeyRepo.findOne({ where: { id, userId } });
    return key && !key.revoked ? key : null;
  }

  /**
   * What a key may do, changed in place. Never to nothing: an empty list is
   * stored as the unscoped key, so the onboarding scope every key gets at birth
   * stays on it.
   */
  async updateScopes(
    id: string,
    userId: string,
    scopes: string[],
  ): Promise<ApiKeyEntity | null> {
    const key = await this.findOwned(id, userId);
    if (!key) return null;
    const before = key.scopes;
    key.scopes = [...new Set([...scopes, MCP_SCOPE.ONBOARDING_READ])];
    // This column alone: saving the row would undo a limit or a revocation
    // written since it was read.
    const written = await this.apiKeyRepo.update(
      { id, userId, revoked: false },
      { scopes: key.scopes },
    );
    if (!written.affected) return null;
    if (!before?.length || before.some((s) => !key.scopes.includes(s))) {
      closeSocketsOfKey(id);
    }
    return key;
  }

  /** The row of a key whatever its state, revoked or expired included. */
  findAny(key: string): Promise<ApiKeyEntity | null> {
    return this.apiKeyRepo.findOne({
      where: { keyHash: In(storedForms(key)) },
    });
  }

  async findValid(key: string): Promise<ApiKeyEntity | null> {
    return this.ifValid(await this.findAny(key));
  }

  /** The same for a key known by its row, when what was presented only names it. */
  async findValidById(id: string): Promise<ApiKeyEntity | null> {
    return this.ifValid(await this.findById(id));
  }

  private ifValid(record: ApiKeyEntity | null): ApiKeyEntity | null {
    if (!record || record.revoked || record.pausedAt) return null;
    const { keyHash, temporaryInstancesOnly } = record;
    if (hasNoSecret(keyHash)) return null;
    if (keyHash !== storedForm(keyHash, !!temporaryInstancesOnly)) return null;
    if (record.expiresAt && record.expiresAt < new Date()) return null;
    return record;
  }

  async listForUser(userId: string): Promise<ApiKeyEntity[]> {
    return this.apiKeyRepo.find({
      where: { userId },
      order: { createdAt: 'DESC' },
      select: [
        'id',
        'name',
        'revoked',
        'createdAt',
        'expiresAt',
        'lastUsedAt',
        'userId',
        'scopes',
        'skillVersion',
        'applicationIds',
        'projectIds',
        'temporaryInstancesOnly',
      ],
    });
  }

  /**
   * Record which instructions the holder of this key says it is working from.
   *
   * Awaited, unlike {@link touch}: this is not on the hot path — it is one call
   * an agent makes when it starts — and a check-in the caller is told succeeded
   * while the write was dropped is worse than a slow one. The reply says
   * `recorded` and has to be telling the truth.
   */
  async recordSkillVersion(id: string, version: string): Promise<boolean> {
    const result = await this.apiKeyRepo.update(
      { id },
      {
        skillVersion: version,
      },
    );
    return (result.affected ?? 0) > 0;
  }

  async findById(id: string): Promise<ApiKeyEntity | null> {
    return this.apiKeyRepo.findOne({ where: { id } });
  }

  /**
   * A secret for a key that keeps none, good until {@link disarm}. The row and
   * everything attached to it stay the same, only the secret is new.
   */
  async arm(id: string): Promise<string | null> {
    const key = `${API_KEY_PREFIX}${crypto.randomUUID()}`;
    const opens = { id, revoked: false, pausedAt: IsNull() };
    const row = await this.apiKeyRepo.findOne({ where: opens });
    if (!row) return null;
    const { affected } = await this.apiKeyRepo.update(opens, {
      keyHash: storedForm(hashApiKey(key), !!row.temporaryInstancesOnly),
    });
    return affected ? key : null;
  }

  /**
   * Nothing opens with this key any more, until it is armed again. With the
   * secret it was armed with, only if that is still the one it has.
   */
  async disarm(id: string, secret?: string): Promise<void> {
    const { affected } = await this.apiKeyRepo.update(
      { id, ...(secret ? { keyHash: In(storedForms(secret)) } : {}) },
      { keyHash: withoutSecret() },
    );
    if (affected) closeSocketsOfKey(id);
  }

  /** Whether it is the key of a Workspace or of an Operator, which stops with it. */
  async isLent(id: string): Promise<boolean> {
    const [{ lent }] = await this.apiKeyRepo.query(
      `SELECT EXISTS (SELECT 1 FROM "agent_operators" WHERE "keyId" = $1)
           OR EXISTS (SELECT 1 FROM "workspaces" WHERE "keyId" = $1) AS lent`,
      [id],
    );
    return lent;
  }

  async revokeById(id: string, userId: string): Promise<boolean> {
    const result = await this.apiKeyRepo.update(
      { id, userId, revoked: false },
      { revoked: true },
    );
    if (!result.affected) return false;
    closeSocketsOfKey(id);
    return true;
  }

  /**
   * Close every key this person still holds, and say how many.
   *
   * Revoked, not deleted, and the difference is the whole point: a revoked row
   * still says *there was a credential here and it was closed on this date*,
   * which is what somebody investigating an incident needs. A deleted row says
   * nothing at all, and this table has no foreign key to `users`, so deleting
   * on this path is also how the orphan rows decision 66 had to sweep by hand
   * got there in the first place.
   */
  async revokeAllForUser(userId: string): Promise<number> {
    if (!userId) return 0;
    const result = await this.apiKeyRepo.update(
      { userId, revoked: false },
      { revoked: true },
    );
    closeSocketsOfOwner(userId);
    return result.affected ?? 0;
  }

  async revokeByName(name: string): Promise<void> {
    await this.apiKeyRepo.update({ name, revoked: false }, { revoked: true });
  }

  /**
   * Adopt a key minted outside this service — today only the one the installer
   * puts in `FLUI_CLI_API_KEY`, which the bootstrap seeder writes at boot.
   *
   * It exists so that the seeder never touches the column directly: there must
   * be exactly one place that knows the stored value is a digest, or the next
   * writer stores a plaintext next to hashes and it authenticates nothing.
   */
  async adoptExternalKey(
    plaintext: string,
    name: string,
    userId: string,
  ): Promise<'seeded' | 'already-present'> {
    if (await this.findAny(plaintext)) return 'already-present';
    const keyHash = hashApiKey(plaintext);
    await this.apiKeyRepo.save({ keyHash, name, revoked: false, userId });
    return 'seeded';
  }
}
