import {
  BadRequestException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import * as crypto from 'node:crypto';
import { AppEndpointEntity } from '../../dns/entities/app-endpoint.entity';
import { UserEntity } from '../../auth/entities/user.entity';
import { refuseIfBlocked } from '../../auth/utils/user-presence.util';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { ApiKeyStrategy } from '../../auth/strategies/api-key.strategy';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import { CacheService } from '../../common/cache/cache.service';
import { signInPage } from '../utils/sign-in-page.util';
import { GatewayAuthzService } from './gateway-authz.service';
import { stripTrailingSlashes } from '../../../common/utils/url.util';

/**
 * `__Host-` makes the browser refuse the cookie unless it is Secure, has no
 * Domain and covers the whole host, so a sibling sub-domain cannot plant one.
 * The route is in the name because one host can carry several routes, each
 * signed with its own key.
 */
export const GATEWAY_SSO_COOKIE = '__Host-flui-gw';
export function gatewaySsoCookieName(endpointId: string): string {
  return `${GATEWAY_SSO_COOKIE}-${endpointId.split('-')[0]}`;
}
/** The path on the route's own host that turns a code into the cookie. */
export const GATEWAY_SSO_CALLBACK = '/.flui-sso/callback';

const CODE_TTL_SECONDS = 60;
const SESSION_SECONDS = 8 * 60 * 60;

/** Version, person, end; and the API key from the second on. The third is an agent's, with or without one. */
const FIELDS: Record<string, number> = { v1: 3, v2: 4, v3: 4 };

const expiryOf = (cookie: string): number =>
  Number(cookie.split('.')[2]) * 1000;

/** Whoever a cookie names, and the API key it was asked with, if it was one. */
interface Holder {
  userId: string;
  keyId?: string;
  agent?: boolean;
}

interface PendingCode extends Holder {
  endpointId: string;
  returnUrl: string;
}

/**
 * Browser sign-in for gateway routes that require a Flui login.
 *
 * The route's host is not Flui's, so Flui's own session can never be sent
 * there: it would reach the application behind the route, which could then
 * act as the person against Flui. What the host gets instead is a cookie that
 * only says "this person signed in for this route", signed with a key derived
 * for that route alone and short-lived; the role is checked again on every
 * request, so a grant removed takes effect at once.
 *
 * The dashboard, where the person is signed in, asks for a one-time code for
 * one route and one address on it; the route's host exchanges it once, within
 * a minute, for the cookie.
 */
@Injectable()
export class GatewaySsoService {
  constructor(
    @InjectRepository(AppEndpointEntity)
    private readonly endpoints: Repository<AppEndpointEntity>,
    @InjectRepository(UserEntity)
    private readonly users: Repository<UserEntity>,
    private readonly authz: GatewayAuthzService,
    private readonly encryption: EncryptionService,
    private readonly cache: CacheService,
    private readonly config: ConfigService,
    private readonly keys: ApiKeyStrategy,
  ) {}

  /** Where a browser without a session is sent to sign in. */
  loginUrl(endpointId: string, returnUrl: string): string {
    const query = new URLSearchParams({ route: endpointId, return: returnUrl });
    return `${signInPage(this.config)}?${query.toString()}`;
  }

  /**
   * A one-time code for a person already signed in to Flui. Refused unless
   * the person may open the route now, and unless the address they will be
   * sent back to is on the route's own host — anything else would make this
   * an open redirect carrying a credential.
   */
  async issueCode(
    user: AuthenticatedUser,
    endpointId: string,
    returnUrl: string,
    keyId?: string,
  ): Promise<{ redirect: string }> {
    const { endpoint } = await this.authz.authorizeRoute(user, endpointId);
    const target = this.sameHostUrl(returnUrl, endpoint.fqdn);
    const code = crypto.randomBytes(32).toString('base64url');
    await this.cache.set<PendingCode>(
      this.codeKey(code),
      {
        userId: user.userId,
        keyId,
        endpointId,
        returnUrl: target.toString(),
      },
      { ttl: CODE_TTL_SECONDS },
    );
    // Under the route's own path: a route that owns only `/api` of its host
    // would never see a callback at the root.
    const prefix = stripTrailingSlashes(endpoint.gatewayConfig?.path ?? '');
    const callback = new URL(
      `https://${endpoint.fqdn}${prefix}${GATEWAY_SSO_CALLBACK}`,
    );
    callback.searchParams.set('code', code);
    return { redirect: callback.toString() };
  }

  /** Spend a code on the route it was issued for; it never works twice. */
  async exchangeCode(
    endpointId: string,
    code: string | null,
  ): Promise<{ cookie: string; returnUrl: string }> {
    if (!code) throw new UnauthorizedException('sign-in code missing');
    const key = this.codeKey(code);
    const pending = await this.cache.get<PendingCode>(key);
    await this.cache.delete(key);
    if (pending?.endpointId !== endpointId) {
      throw new UnauthorizedException(
        'sign-in code expired or already used — open the page again',
      );
    }
    return {
      cookie: this.serializeCookie(endpointId, this.mint(pending, endpointId)),
      returnUrl: pending.returnUrl,
    };
  }

  /**
   * What opens one address without a browser: the cookie signing in there
   * gives, for something that sends it by hand. It opens no other address, and
   * stops with the role, the account or the API key it was asked with.
   */
  async addressKey(
    user: AuthenticatedUser,
    endpointId: string,
    { keyId, agent, until }: { keyId?: string; agent?: boolean; until: Date },
  ): Promise<{ cookie: string; until: Date }> {
    await this.authz.authorizeRoute(user, endpointId);
    const value = this.mint({ userId: user.userId, keyId, agent }, endpointId, {
      until: until.getTime(),
    });
    return {
      cookie: `${gatewaySsoCookieName(endpointId)}=${value}`,
      until: new Date(expiryOf(value)),
    };
  }

  /**
   * The person a route's cookie names, rebuilt from their account as it is
   * now — never from what the cookie says about their role.
   */
  async userFromCookie(
    endpointId: string,
    cookieHeader: string | undefined,
  ): Promise<AuthenticatedUser | null> {
    const value = this.readCookie(endpointId, cookieHeader);
    const holder = value ? this.verify(value, endpointId) : null;
    if (!holder) return null;
    const { userId, keyId, agent } = holder;
    if (agent) await this.authz.refuseAgent(endpointId);
    if (keyId) return this.userOfKey(userId, keyId);
    const account = await this.users.findOne({ where: { id: userId } });
    if (!account) return null;
    refuseIfBlocked(account);
    return {
      userId: account.id,
      email: account.email,
      name: account.displayName ?? account.name ?? null,
      roles: {},
      role: account.role,
      isAdmin: account.isAdmin,
    };
  }

  /** With the limits the key has now: they may have changed since. */
  private async userOfKey(
    userId: string,
    keyId: string,
  ): Promise<AuthenticatedUser | null> {
    try {
      const user = await this.keys.principalOfKey(keyId);
      return user?.userId === userId ? user : null;
    } catch (error) {
      if (error instanceof UnauthorizedException) return null;
      throw error;
    }
  }

  /** When the route's cookie in this header stops being valid, in ms. */
  cookieExpiresAt(
    endpointId: string,
    cookieHeader: string | undefined,
    now = Date.now(),
  ): number | null {
    const value = this.readCookie(endpointId, cookieHeader);
    if (!value || !this.verify(value, endpointId, now)) return null;
    return expiryOf(value);
  }

  mint(
    { userId, keyId, agent }: Holder,
    endpointId: string,
    { now = Date.now(), until = Infinity } = {},
  ): string {
    const exp = Math.floor(
      Math.min(now + SESSION_SECONDS * 1000, until) / 1000,
    );
    const plain = keyId
      ? `v2.${userId}.${exp}.${keyId}`
      : `v1.${userId}.${exp}`;
    const body = agent ? `v3.${userId}.${exp}.${keyId ?? ''}` : plain;
    return `${body}.${this.sign(body, endpointId)}`;
  }

  verify(value: string, endpointId: string, now = Date.now()): Holder | null {
    const parts = value.split('.');
    const mac = parts.pop() ?? '';
    const [version, userId, expRaw, keyId] = parts;
    if (parts.length !== FIELDS[version]) return null;
    const expected = this.sign(parts.join('.'), endpointId);
    const a = Buffer.from(mac);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    if (Number(expRaw) * 1000 <= now) return null;
    return {
      userId,
      ...(keyId && { keyId }),
      ...(version === 'v3' && { agent: true }),
    };
  }

  serializeCookie(endpointId: string, value: string): string {
    return `${gatewaySsoCookieName(endpointId)}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${SESSION_SECONDS}`;
  }

  private sign(body: string, endpointId: string): string {
    const key = this.encryption.deriveSubkey(`gateway-sso.${endpointId}`);
    return crypto.createHmac('sha256', key).update(body).digest('base64url');
  }

  private readCookie(
    endpointId: string,
    header: string | undefined,
  ): string | null {
    const wanted = gatewaySsoCookieName(endpointId);
    for (const part of (header ?? '').split(';')) {
      const [name, ...rest] = part.trim().split('=');
      if (name === wanted) return rest.join('=');
    }
    return null;
  }

  private sameHostUrl(raw: string, fqdn: string): URL {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw new BadRequestException('return address is not a URL');
    }
    if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== fqdn) {
      throw new BadRequestException(
        `sign-in can only return to https://${fqdn}`,
      );
    }
    return url;
  }

  private codeKey(code: string): string {
    const digest = crypto.createHash('sha256').update(code).digest('hex');
    return `gateway-sso:code:${digest}`;
  }

  /** The address the browser asked for, read from what the proxy forwarded. */
  static originalUrl(
    fqdn: string,
    forwardedUri: string | undefined,
  ): string | null {
    if (!forwardedUri?.startsWith('/')) return null;
    return `https://${fqdn}${forwardedUri}`;
  }

  async endpointFqdn(endpointId: string): Promise<string> {
    const endpoint = await this.endpoints.findOne({
      where: { id: endpointId },
    });
    if (!endpoint) {
      throw new NotFoundException(`route ${endpointId} does not exist`);
    }
    return endpoint.fqdn;
  }
}
