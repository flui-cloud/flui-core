import type { ConfigService } from '@nestjs/config';

/** The page of the dashboard where a browser without a session signs in for a route. */
export function signInPage(config: ConfigService): string {
  let base =
    config.get<string>('FRONTEND_URL') ??
    config.get<string>('DASHBOARD_URL') ??
    'http://localhost:4200';
  while (base.endsWith('/')) base = base.slice(0, -1);
  return `${base}/gateway-login`;
}
