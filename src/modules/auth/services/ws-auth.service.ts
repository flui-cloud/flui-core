import {
  Injectable,
  Logger,
  OnModuleInit,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import * as http from 'node:http';
import { JwksClient } from 'jwks-rsa';
import { Server, Socket } from 'socket.io';
import { ApiKeyStrategy } from '../strategies/api-key.strategy';
import { AuthenticatedUser } from '../interfaces/authenticated-user.interface';
import { JwtPayload } from '../interfaces/jwt-payload.interface';
import { IdentityRole, UserEntity } from '../entities/user.entity';
import { FLUI_SESSION_COOKIE } from '../utils/cookie-extractor.util';
import { projectRolesOf } from '../utils/credential-ceiling.util';
import { followKey } from '../utils/key-sockets.util';
import { isDashboardOrigin } from '../web-session/web-session.core';
import { readSessionCookie } from '../web-session/web-session.cookies';
import { LiveSocketsService } from '../web-session/live-sockets.service';
import { WebSessionService } from '../web-session/web-session.service';
import { carriesFluiAudience } from '../utils/oidc-audience.util';

/** Read by the dashboard, which then asks the person to sign in again. */
export const SESSION_ENDED_MESSAGE = 'Session ended';

const ROLE_PRECEDENCE: IdentityRole[] = [
  IdentityRole.ADMIN,
  IdentityRole.USER,
  IdentityRole.READONLY,
];

@Injectable()
export class WsAuthService implements OnModuleInit {
  private readonly logger = new Logger(WsAuthService.name);

  private jwksClient: JwksClient | null = null;
  private issuer: string | undefined;

  constructor(
    private readonly configService: ConfigService,
    private readonly jwtService: JwtService,
    private readonly apiKeyStrategy: ApiKeyStrategy,
    @InjectRepository(UserEntity)
    private readonly userRepo: Repository<UserEntity>,
    private readonly webSessions: WebSessionService,
    private readonly sockets: LiveSocketsService,
  ) {}

  /** Sockets of this gateway close with the session or the access behind them. */
  watch(server: Server): void {
    this.sockets.watch(server);
  }

  onModuleInit(): void {
    const rawIssuer =
      this.configService.get<string>('OIDC_ISSUER') ||
      this.configService.get<string>('ZITADEL_ISSUER') ||
      '';
    this.issuer = rawIssuer && rawIssuer !== 'https://' ? rawIssuer : undefined;

    const internalJwksUri =
      this.configService.get<string>('OIDC_JWKS_URI') ||
      this.configService.get<string>('ZITADEL_JWKS_URI');
    const jwksUri =
      internalJwksUri || (this.issuer ? `${this.issuer}/oauth/v2/keys` : '');

    if (!jwksUri) {
      this.logger.warn(
        'WsAuthService initialized without OIDC issuer/JWKS — OIDC socket auth will fail',
      );
      return;
    }

    const issuerHost = this.issuer ? new URL(this.issuer).host : '';
    const opts: Record<string, unknown> = {
      cache: true,
      rateLimit: true,
      jwksRequestsPerMinute: 5,
      jwksUri,
    };
    if (internalJwksUri?.startsWith('http://')) {
      opts.requestAgent = new http.Agent();
      opts.requestHeaders = { Host: issuerHost };
    }
    this.jwksClient = new JwksClient(opts as never);
  }

  async authenticate(socket: Socket): Promise<AuthenticatedUser> {
    const token =
      this.extractToken(socket) ??
      (await this.dashboardToken(socket)) ??
      this.olderToken(socket);
    if (!token) {
      throw new UnauthorizedException('Missing authentication token');
    }
    if (token.startsWith('flui_')) {
      const { user, keyId } =
        await this.apiKeyStrategy.validateWithRecord(token);
      followKey(socket, keyId, user.userId);
      return user;
    }
    return process.env.AUTH_MODE === 'local'
      ? this.verifyLocal(token)
      : this.verifyOidc(token);
  }

  private extractToken(socket: Socket): string | null {
    const auth = socket.handshake.auth as { token?: unknown } | undefined;
    if (auth && typeof auth.token === 'string' && auth.token) {
      return auth.token.replace(/^Bearer\s+/i, '');
    }
    const header = socket.handshake.headers.authorization;
    if (typeof header === 'string' && header) {
      return header.replace(/^Bearer\s+/i, '');
    }
    // Deliberately no `handshake.query.token` fallback. A bearer in the query
    // string is written to every proxy and access log between the browser and
    // here, and kept there for the log's retention. Every first-party client
    // sends `auth.token`; the header and the session cookies are the other
    // ways in.
    return null;
  }

  /**
   * The cookie of a sign-in made before the dashboard had sessions of its own.
   * Read last, as it is for a request: a browser may still hold both.
   */
  private olderToken(socket: Socket): string | null {
    const token = this.extractSessionCookie(
      socket.handshake.headers.cookie ?? '',
    );
    if (token && !token.startsWith('flui_')) socket.data.olderSignIn = true;
    return token;
  }

  /** The dashboard's own session, only for a page of the dashboard. */
  private async dashboardToken(socket: Socket): Promise<string | null> {
    const { headers } = socket.handshake;
    const secret = readSessionCookie(headers.cookie);
    if (!secret || !isDashboardOrigin(headers.origin)) return null;
    const credential = await this.webSessions.credentialFor(secret);
    if (
      credential.state !== 'live' &&
      this.extractSessionCookie(headers.cookie ?? '')
    ) {
      return null;
    }
    if (credential.state !== 'live') {
      throw new UnauthorizedException(
        credential.state === 'ended'
          ? SESSION_ENDED_MESSAGE
          : 'The sign-in service does not answer',
      );
    }
    socket.data.webSessionId = credential.sessionId;
    return credential.token;
  }

  private extractSessionCookie(cookieHeader: string): string | null {
    for (const part of cookieHeader.split(';')) {
      const trimmed = part.trim();
      if (!trimmed.startsWith(`${FLUI_SESSION_COOKIE}=`)) continue;
      const raw = trimmed.slice(FLUI_SESSION_COOKIE.length + 1);
      if (!raw) return null;
      try {
        return decodeURIComponent(raw);
      } catch {
        return raw;
      }
    }
    return null;
  }

  private async verifyLocal(token: string): Promise<AuthenticatedUser> {
    const user = await this.verifyLocalToken(token);
    await this.refuseBlocked(user.userId);
    return user;
  }

  /** A blocked person keeps no live socket, whatever token they still hold. */
  private async refuseBlocked(userId: string): Promise<void> {
    const person = await this.userRepo.findOne({
      where: { id: userId },
      select: { id: true, blockedAt: true },
    });
    if (person?.blockedAt) {
      throw new UnauthorizedException('This account has been blocked');
    }
  }

  private async verifyLocalToken(token: string): Promise<AuthenticatedUser> {
    try {
      const payload = await this.jwtService.verifyAsync<{
        sub: string;
        email: string;
        isAdmin?: boolean;
        role?: IdentityRole;
      }>(token);
      return {
        userId: payload.sub,
        email: payload.email,
        roles: {},
        role:
          payload.role ??
          (payload.isAdmin ? IdentityRole.ADMIN : IdentityRole.USER),
        isAdmin: !!payload.isAdmin,
      };
    } catch {
      throw new UnauthorizedException('Invalid local JWT');
    }
  }

  /** The claims of an access token this installation's provider issued for Flui. */
  async oidcPayload(token: string): Promise<JwtPayload> {
    if (!this.jwksClient) {
      throw new UnauthorizedException('OIDC not configured');
    }
    try {
      const decoded = this.jwtService.decode(token, { complete: true }) as {
        header?: { kid?: string };
      } | null;
      const kid = decoded?.header?.kid;
      if (!kid) {
        throw new Error('Missing kid');
      }
      const signingKey = await this.jwksClient.getSigningKey(kid);
      const publicKey = signingKey.getPublicKey();
      const payload = await this.jwtService.verifyAsync<JwtPayload>(token, {
        secret: publicKey,
        algorithms: ['RS256'],
        issuer: this.issuer,
      });
      if (!carriesFluiAudience(payload.aud)) {
        throw new Error('Token not issued for Flui');
      }
      return payload;
    } catch (err) {
      this.logger.debug(
        `OIDC verify failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      throw new UnauthorizedException('Invalid OIDC JWT');
    }
  }

  private async verifyOidc(token: string): Promise<AuthenticatedUser> {
    const payload = await this.oidcPayload(token);

    // Both claim shapes, the same way `JwtStrategy` reads them (decision 115).
    // This door used to read only the human one, and a machine identity — which
    // is the thing most likely to present a token to a socket — carries its
    // roles under `urn:zitadel:iam:org:project:<projectId>:roles`. Reading one
    // of the two left `roles` empty, which is not a narrow answer downstream:
    // it is *no* answer, and the ceiling derived from it is `null`, meaning no
    // ceiling at all.
    const roles = projectRolesOf(payload);
    const claimedRole = this.pickHighestRole(roles);

    const user = await this.userRepo.findOne({
      where: { oidcSub: payload.sub },
    });
    if (!user) {
      throw new UnauthorizedException(
        'User not provisioned — sign in via HTTP first',
      );
    }
    if (user.blockedAt) {
      throw new UnauthorizedException('This account has been blocked');
    }
    return {
      userId: user.id,
      email: user.email,
      roles,
      role: user.role ?? claimedRole,
      isAdmin: user.isAdmin,
    };
  }

  private pickHighestRole(
    roles: Record<string, Record<string, string>>,
  ): IdentityRole {
    const claimed = Object.keys(roles);
    for (const role of ROLE_PRECEDENCE) {
      if (claimed.includes(role)) return role;
    }
    return IdentityRole.USER;
  }
}
