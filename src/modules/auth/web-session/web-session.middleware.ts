import { Injectable, Logger, NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { isDashboardOrigin } from './web-session.core';
import { readSessionCookie } from './web-session.cookies';
import { WebSessionService } from './web-session.service';

/** What the cookie of this request turned out to be. A symbol: nothing a caller sends can set it. */
export const WEB_SESSION = Symbol('webSession');

export type RequestWebSession =
  | { state: 'live'; sessionId: string }
  | { state: 'ended' | 'unavailable' };

export type RequestWithWebSession = Request & {
  [WEB_SESSION]?: RequestWebSession;
};

export function currentSession(req: RequestWithWebSession): string | undefined {
  const session = req[WEB_SESSION];
  return session?.state === 'live' ? session.sessionId : undefined;
}

/**
 * Turns the dashboard's cookie into the bearer token the rest of the API
 * already checks. A header the caller sent wins, and a cookie brought by any
 * page but the dashboard is as if it were not there.
 */
@Injectable()
export class WebSessionMiddleware implements NestMiddleware {
  private readonly logger = new Logger(WebSessionMiddleware.name);

  constructor(private readonly sessions: WebSessionService) {}

  async use(
    req: RequestWithWebSession,
    _res: Response,
    next: NextFunction,
  ): Promise<void> {
    const secret = req.headers.authorization
      ? null
      : readSessionCookie(req.headers.cookie);
    if (!secret || !isDashboardOrigin(req.headers.origin)) return next();
    try {
      const credential = await this.sessions.credentialFor(secret);
      if (credential.state === 'live') {
        req.headers.authorization = `Bearer ${credential.token}`;
        req[WEB_SESSION] = { state: 'live', sessionId: credential.sessionId };
      } else {
        req[WEB_SESSION] = { state: credential.state };
      }
    } catch (error) {
      this.logger.warn(`Could not read a session: ${String(error)}`);
      req[WEB_SESSION] = { state: 'unavailable' };
    }
    next();
  }
}
