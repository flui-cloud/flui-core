import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { serviceConnection } from '../../sandbox/visitors/provider-connection';
import { OidcProviderAdminClient } from './oidc-provider-admin.service';

/**
 * An earlier version could write a sign-in policy without what may be asked
 * after the password, and from then on the provider let people in with the
 * password alone, whatever second step they had set up.
 */
@Injectable()
export class OidcSecondFactors implements OnApplicationBootstrap {
  private readonly logger = new Logger(OidcSecondFactors.name);

  constructor(private readonly provider: OidcProviderAdminClient) {}

  onApplicationBootstrap(): void {
    void this.restore();
  }

  @Cron(CronExpression.EVERY_HOUR)
  async restore(): Promise<void> {
    if ((process.env.AUTH_MODE ?? '').toLowerCase() !== 'oidc') return;
    const conn = serviceConnection();
    if (!conn) return;
    try {
      if (await this.provider.restoreSecondFactors(conn.pat, conn.host)) {
        this.logger.warn(
          'The sign-in page had stopped asking for a second step: it asks again',
        );
      }
    } catch (error) {
      this.logger.warn(
        `Could not check the second step of the sign-in: ${(error as Error).message}`,
      );
    }
  }
}
