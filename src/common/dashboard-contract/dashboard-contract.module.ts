import {
  ConflictException,
  MiddlewareConsumer,
  Module,
  NestModule,
} from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { readSessionCookie } from '../../modules/auth/web-session/web-session.cookies';

export const DASHBOARD_CONTRACT_HEADER = 'x-flui-dashboard';
export const DASHBOARD_OUTDATED_CODE = 'DASHBOARD_OUTDATED';

/**
 * The oldest dashboard whose changes this API still understands. Raise it,
 * together with `DASHBOARD_CONTRACT` in the dashboard, when a page left open
 * across an update could ask for something that now means something else.
 */
export const OLDEST_DASHBOARD = 1;

const READS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * What gives access up, or gets it back, means the same whatever the page; and
 * the page that adds a device is the API's own.
 */
const ALWAYS_TAKEN =
  /\/(?:auth\/web-session\/[^/]+|device-setup\/[^/]+|account\/(?:sessions|notifications)(?:\/[^/]+)?)\/?$/;

/**
 * Only the dashboard is concerned: it names its version, and a page too old to
 * name one still brings the browser's cookie. Keys and the CLI bring neither.
 */
export function refuseOldDashboard(
  oldest: number,
  req: Pick<Request, 'method' | 'headers' | 'path'>,
): void {
  const sent =
    req.headers[DASHBOARD_CONTRACT_HEADER] ??
    (readSessionCookie(req.headers.cookie) ? '0' : undefined);
  if (sent === undefined || READS.has(req.method)) return;
  if (Number(sent) >= oldest || ALWAYS_TAKEN.test(req.path)) return;
  throw new ConflictException({
    statusCode: 409,
    code: DASHBOARD_OUTDATED_CODE,
    message:
      'Flui was updated while this page was open. Nothing was changed: reload the page and try again.',
  });
}

@Module({})
export class DashboardContractModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer
      .apply((req: Request, _res: Response, next: NextFunction) => {
        refuseOldDashboard(OLDEST_DASHBOARD, {
          method: req.method,
          headers: req.headers,
          path: req.originalUrl.split('?')[0],
        });
        next();
      })
      .forRoutes('{*path}');
  }
}
