import {
  BadRequestException,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { JwtService } from '@nestjs/jwt';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, LessThan, MoreThan, Not, Repository } from 'typeorm';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import { UserEntity } from '../entities/user.entity';
import {
  ProviderRefusedError,
  ProviderTokens,
  SignInProviderClient,
} from './sign-in-provider.client';
import { WebSessionEntity, WebSignInEntity } from './web-session.entity';
import { WebSessionEvents } from './web-session.events';
import {
  RENEW_BACKOFF_MS,
  SEEN_EVERY_MS,
  SIGN_IN_EXPIRED_CODE,
  SIGN_IN_TTL_MS,
  SIGN_IN_UNAVAILABLE_CODE,
  challengeOf,
  hashOf,
  safeReturnPath,
  secretValue,
  sessionLife,
  tokenUse,
} from './web-session.core';

const SCOPE = 'openid profile email offline_access';
/** Lets the person's own answer act on their account at the provider, which signing in does not. */
const OWN_ACCOUNT_SCOPE = 'openid urn:zitadel:iam:org:project:id:zitadel:aud';
/** Between the provider's clock and this one. */
const CLOCK_MS = 60_000;
const RENEW_CLAIM_MS = 10_000;
const WAIT_STEP_MS = 150;

export type SessionCredential =
  | { state: 'live'; token: string; sessionId: string; userId: string }
  /** Signed out, expired, or ended by the identity provider. */
  | { state: 'ended' }
  /** The provider has to confirm it and does not answer. */
  | { state: 'unavailable' };

export interface OpenedSession {
  id: string;
  secret: string;
  expiresAt: Date;
}

/** Asked again of somebody already signed in, for one thing. It never opens a session. */
export type SignInPurpose = 'device';

interface SignInSecrets {
  verifier: string;
  nonce: string;
  purpose?: SignInPurpose;
  startedAt?: number;
}

export interface SignInAnswer {
  tokens: ProviderTokens;
  clientId: string;
  returnTo: string;
  sub?: string;
}

@Injectable()
export class WebSessionService {
  private readonly logger = new Logger(WebSessionService.name);

  constructor(
    @InjectRepository(WebSessionEntity)
    private readonly sessions: Repository<WebSessionEntity>,
    @InjectRepository(WebSignInEntity)
    private readonly signIns: Repository<WebSignInEntity>,
    @InjectRepository(UserEntity)
    private readonly users: Repository<UserEntity>,
    private readonly encryption: EncryptionService,
    private readonly provider: SignInProviderClient,
    private readonly jwt: JwtService,
    private readonly events: WebSessionEvents,
  ) {}

  /** The address of the sign-in page. What proves the answer is ours stays here. */
  async begin(params: {
    issuer: string;
    clientId: string;
    redirectUri: string;
    returnTo: unknown;
    browser: string;
    switchAccount?: boolean;
    /** The page that brings the answer back reads it off the state. */
    purpose?: SignInPurpose;
    loginHint?: string;
    now?: Date;
  }): Promise<string> {
    const now = params.now ?? new Date();
    const { purpose } = params;
    const state = purpose ? `${purpose}.${secretValue()}` : secretValue();
    const secrets: SignInSecrets = {
      verifier: secretValue(),
      nonce: secretValue(),
      ...(purpose ? { purpose, startedAt: now.getTime() } : {}),
    };
    await this.signIns.insert({
      stateHash: hashOf(state),
      browserHash: hashOf(params.browser),
      secretsSealed: this.encryption.encrypt(JSON.stringify(secrets)),
      clientId: params.clientId,
      redirectUri: params.redirectUri,
      returnTo: safeReturnPath(params.returnTo),
      expiresAt: new Date(now.getTime() + SIGN_IN_TTL_MS),
    });
    const query = new URLSearchParams({
      client_id: params.clientId,
      redirect_uri: params.redirectUri,
      response_type: 'code',
      scope: purpose ? OWN_ACCOUNT_SCOPE : SCOPE,
      state,
      nonce: secrets.nonce,
      code_challenge: challengeOf(secrets.verifier),
      code_challenge_method: 'S256',
      ...(params.switchAccount ? { prompt: 'select_account' } : {}),
      ...(purpose ? { prompt: 'login' } : {}),
      ...(params.loginHint ? { login_hint: params.loginHint } : {}),
    });
    return `${params.issuer}/oauth/v2/authorize?${query.toString()}`;
  }

  /** Each answer is taken once: the row goes with the read, whatever comes after. */
  async answer(params: {
    state: string;
    code: string;
    browser: string | null;
    purpose?: SignInPurpose;
    now?: Date;
  }): Promise<SignInAnswer> {
    const now = params.now ?? new Date();
    const pending = await this.signIns.findOne({
      where: { stateHash: hashOf(params.state) },
    });
    const taken =
      !!pending &&
      !!params.browser &&
      pending.browserHash === hashOf(params.browser) &&
      !!(await this.signIns.delete({ id: pending.id })).affected;
    if (!taken || pending.expiresAt <= now) throw signInExpired();

    const secrets = JSON.parse(
      this.encryption.decrypt(pending.secretsSealed),
    ) as SignInSecrets;
    if (secrets.purpose !== params.purpose) throw signInExpired();
    let tokens: ProviderTokens;
    try {
      tokens = await this.provider.exchange({
        clientId: pending.clientId,
        code: params.code,
        verifier: secrets.verifier,
        redirectUri: pending.redirectUri,
      });
    } catch (error) {
      if (error instanceof ProviderRefusedError) throw signInExpired();
      throw signInUnavailable();
    }
    const claims = this.jwt.decode<{
      nonce?: string;
      sub?: string;
      auth_time?: number;
    } | null>(tokens.idToken ?? '');
    if (claims?.nonce !== secrets.nonce) {
      throw new BadRequestException('This sign-in does not belong here');
    }
    // The address asks for the password again, and a person could edit it.
    if (
      secrets.startedAt &&
      (claims.auth_time ?? 0) * 1000 < secrets.startedAt - CLOCK_MS
    ) {
      throw signInExpired();
    }
    return {
      tokens,
      clientId: pending.clientId,
      returnTo: pending.returnTo,
      sub: claims.sub,
    };
  }

  /** Something kept for a page that cannot be shown it, named by a value only that page has. */
  async hold(value: object, now = new Date()): Promise<string> {
    const ticket = secretValue();
    await this.signIns.insert({
      stateHash: hashOf(heldName(ticket)),
      browserHash: '',
      secretsSealed: this.encryption.encrypt(JSON.stringify(value)),
      clientId: '',
      redirectUri: '',
      returnTo: '/',
      expiresAt: new Date(now.getTime() + SIGN_IN_TTL_MS),
    });
    return ticket;
  }

  /** `take` gives it once: whoever comes after finds nothing. */
  async held<T>(
    ticket: string,
    take: boolean,
    now = new Date(),
  ): Promise<T | null> {
    const row = await this.signIns.findOne({
      where: { stateHash: hashOf(heldName(ticket)) },
    });
    if (!row || row.expiresAt <= now) return null;
    if (take && !(await this.signIns.delete({ id: row.id })).affected) {
      return null;
    }
    return JSON.parse(this.encryption.decrypt(row.secretsSealed)) as T;
  }

  /** A token taken for one thing, once it is done. */
  async discard(clientId: string, token: string): Promise<void> {
    await this.provider.revoke(clientId, token);
  }

  async open(params: {
    userId: string;
    device: string;
    clientId?: string;
    tokens?: ProviderTokens;
    now?: Date;
  }): Promise<OpenedSession> {
    const now = params.now ?? new Date();
    const secret = secretValue();
    const expiresAt = new Date(now.getTime() + sessionLife().maxMs);
    const { tokens } = params;
    const row = await this.sessions.save(
      this.sessions.create({
        secretHash: hashOf(secret),
        userId: params.userId,
        clientId: params.clientId ?? null,
        accessTokenSealed: tokens
          ? this.encryption.encrypt(tokens.accessToken)
          : null,
        refreshTokenSealed: tokens?.refreshToken
          ? this.encryption.encrypt(tokens.refreshToken)
          : null,
        accessExpiresAt: tokens?.expiresAt ?? null,
        renewedAt: now,
        device: params.device,
        lastSeenAt: now,
        expiresAt,
      }),
    );
    return { id: row.id, secret, expiresAt };
  }

  /** The credential the rest of the API understands, for the value a browser presented. */
  async credentialFor(
    secret: string,
    now = new Date(),
  ): Promise<SessionCredential> {
    const row = await this.live({ secretHash: hashOf(secret) }, now);
    if (!row) return { state: 'ended' };
    this.noteSeen(row, now);
    const token = row.clientId
      ? await this.providerToken(row, now)
      : await this.localToken(row);
    if (typeof token !== 'string') return token;
    return { state: 'live', token, sessionId: row.id, userId: row.userId };
  }

  /** The ones still open among these, for the sockets that outlive a request. */
  async stillOpen(ids: string[], now = new Date()): Promise<Set<string>> {
    if (!ids.length) return new Set();
    const rows = await this.sessions.find({
      where: { id: In(ids), endedAt: IsNull(), expiresAt: MoreThan(now) },
      select: { id: true },
    });
    return new Set(rows.map((r) => r.id));
  }

  async listFor(userId: string, now = new Date()): Promise<WebSessionEntity[]> {
    return this.sessions.find({
      where: {
        userId,
        endedAt: IsNull(),
        expiresAt: MoreThan(now),
        lastSeenAt: MoreThan(new Date(now.getTime() - sessionLife().idleMs)),
      },
      order: { lastSeenAt: 'DESC' },
    });
  }

  /** Ends sessions of one person: this one, that one, or every other one. */
  async end(
    which: { userId: string; id?: string; except?: string },
    reason: string,
  ): Promise<number> {
    const rows = await this.sessions.find({
      where: {
        userId: which.userId,
        endedAt: IsNull(),
        ...(which.id ? { id: which.id } : {}),
        ...(which.except ? { id: Not(which.except) } : {}),
      },
      select: { id: true, clientId: true, refreshTokenSealed: true },
    });
    for (const row of rows) await this.close(row, reason);
    return rows.length;
  }

  /** This browser's own session, by the value it holds. */
  async endBySecret(secret: string | null, reason: string): Promise<void> {
    if (!secret) return;
    const row = await this.sessions.findOne({
      where: { secretHash: hashOf(secret), endedAt: IsNull() },
      select: { id: true, clientId: true, refreshTokenSealed: true },
    });
    if (row) await this.close(row, reason);
  }

  @Cron(CronExpression.EVERY_HOUR)
  async forget(now = new Date()): Promise<void> {
    await this.signIns.delete({ expiresAt: LessThan(now) });
    const dayAgo = new Date(now.getTime() - 24 * 3_600_000);
    await this.sessions.delete({ endedAt: LessThan(dayAgo) });
    await this.sessions.delete({ expiresAt: LessThan(dayAgo) });
    await this.sessions.delete({
      lastSeenAt: LessThan(new Date(dayAgo.getTime() - sessionLife().idleMs)),
    });
  }

  private async live(
    where: { secretHash: string } | { id: string },
    now: Date,
  ): Promise<WebSessionEntity | null> {
    const row = await this.sessions.findOne({
      where,
      select: {
        id: true,
        userId: true,
        clientId: true,
        accessTokenSealed: true,
        refreshTokenSealed: true,
        accessExpiresAt: true,
        renewedAt: true,
        renewingUntil: true,
        lastSeenAt: true,
        expiresAt: true,
        endedAt: true,
      },
    });
    if (!row || row.endedAt || row.expiresAt <= now) return null;
    return now.getTime() - row.lastSeenAt.getTime() < sessionLife().idleMs
      ? row
      : null;
  }

  private noteSeen(row: WebSessionEntity, now: Date): void {
    if (now.getTime() - row.lastSeenAt.getTime() < SEEN_EVERY_MS) return;
    void this.sessions
      .update({ id: row.id }, { lastSeenAt: now })
      .catch(() => undefined);
  }

  private async localToken(
    row: WebSessionEntity,
  ): Promise<string | { state: 'ended' }> {
    const user = await this.users.findOne({ where: { id: row.userId } });
    if (!user || user.blockedAt) return { state: 'ended' };
    return this.jwt.sign({
      sub: user.id,
      email: user.email,
      isAdmin: user.isAdmin,
    });
  }

  private async providerToken(
    row: WebSessionEntity,
    now: Date,
  ): Promise<string | { state: 'ended' } | { state: 'unavailable' }> {
    const use = tokenUse(row, now, !!row.refreshTokenSealed);
    if (use === 'use') return this.openToken(row);
    if (!row.refreshTokenSealed) {
      await this.close(row, 'expired');
      return { state: 'ended' };
    }
    const until = new Date(now.getTime() + RENEW_CLAIM_MS);
    const claimed = await this.sessions
      .createQueryBuilder()
      .update()
      .set({ renewingUntil: until })
      .where('id = :id AND "endedAt" IS NULL AND "renewedAt" = :renewedAt', {
        id: row.id,
        renewedAt: row.renewedAt,
      })
      .andWhere('("renewingUntil" IS NULL OR "renewingUntil" < :now)', { now })
      .execute();
    if (claimed.affected) return this.renew(row, use === 'renew-soon', now);
    if (use === 'renew-soon') return this.openToken(row);
    return this.afterTheOther(row, now);
  }

  private async renew(
    row: WebSessionEntity,
    canWait: boolean,
    now: Date,
  ): Promise<string | { state: 'ended' } | { state: 'unavailable' }> {
    const refreshToken = this.unseal(row.refreshTokenSealed);
    if (!refreshToken) {
      await this.close(row, 'unreadable');
      return { state: 'ended' };
    }
    let tokens: ProviderTokens;
    try {
      tokens = await this.provider.renew(row.clientId as string, refreshToken);
    } catch (error) {
      if (error instanceof ProviderRefusedError) {
        this.logger.log(`Session ${row.id} ended by the identity provider`);
        await this.close(row, 'provider');
        return { state: 'ended' };
      }
      await this.sessions.update(
        { id: row.id },
        {
          renewingUntil: canWait
            ? new Date(now.getTime() + RENEW_BACKOFF_MS)
            : null,
        },
      );
      return canWait ? this.openToken(row) : { state: 'unavailable' };
    }
    const kept = await this.sessions.update(
      { id: row.id, endedAt: IsNull() },
      {
        accessTokenSealed: this.encryption.encrypt(tokens.accessToken),
        ...(tokens.refreshToken
          ? { refreshTokenSealed: this.encryption.encrypt(tokens.refreshToken) }
          : {}),
        accessExpiresAt: tokens.expiresAt,
        renewedAt: now,
        renewingUntil: null,
      },
    );
    if (kept.affected) return tokens.accessToken;
    // Signed out while the provider was answering: the new token goes too.
    if (tokens.refreshToken) {
      await this.provider.revoke(row.clientId as string, tokens.refreshToken);
    }
    return { state: 'ended' };
  }

  /** Another request is renewing the same session: use what it brings back. */
  private async afterTheOther(
    row: WebSessionEntity,
    now: Date,
  ): Promise<string | { state: 'ended' } | { state: 'unavailable' }> {
    for (let waited = 0; waited < RENEW_CLAIM_MS; waited += WAIT_STEP_MS) {
      await new Promise((r) => setTimeout(r, WAIT_STEP_MS));
      const next = await this.live({ id: row.id }, now);
      if (!next) return { state: 'ended' };
      if (next.renewedAt.getTime() !== row.renewedAt.getTime()) {
        return this.openToken(next);
      }
      if (!next.renewingUntil) break;
    }
    return { state: 'unavailable' };
  }

  private async openToken(
    row: WebSessionEntity,
  ): Promise<string | { state: 'ended' }> {
    const token = this.unseal(row.accessTokenSealed);
    if (token) return token;
    await this.close(row, 'unreadable');
    return { state: 'ended' };
  }

  /** Null after a restore under another platform key: the person signs in again. */
  private unseal(sealed: string | null | undefined): string | null {
    if (!sealed) return null;
    try {
      return this.encryption.decrypt(sealed);
    } catch {
      return null;
    }
  }

  private async close(
    row: Pick<WebSessionEntity, 'id' | 'clientId' | 'refreshTokenSealed'>,
    reason: string,
  ): Promise<void> {
    const ended = await this.sessions.update(
      { id: row.id, endedAt: IsNull() },
      {
        endedAt: new Date(),
        endedReason: reason,
        accessTokenSealed: null,
        refreshTokenSealed: null,
      },
    );
    if (!ended.affected) return;
    this.events.ended(row.id);
    const refreshToken = this.unseal(row.refreshTokenSealed);
    if (refreshToken && row.clientId) {
      void this.provider.revoke(row.clientId, refreshToken);
    }
  }
}

const heldName = (ticket: string): string => `held.${ticket}`;

function signInExpired(): UnauthorizedException {
  return new UnauthorizedException({
    statusCode: 401,
    code: SIGN_IN_EXPIRED_CODE,
    message: 'This sign-in took too long or was already used. Sign in again.',
  });
}

function signInUnavailable(): ServiceUnavailableException {
  return new ServiceUnavailableException({
    statusCode: 503,
    code: SIGN_IN_UNAVAILABLE_CODE,
    message: 'The sign-in service does not answer. Try again in a moment.',
  });
}
