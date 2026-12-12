import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { AlertEventsService } from '../observability/services/alert-events.service';
import { AlertRoutingService } from '../observability/services/alert-routing.service';
import { SecurityOverviewService } from './security-overview.service';
import {
  SECURITY_UPDATE_FINGERPRINT,
  securityUpdateAlert,
  securityUpdateStatus,
} from './security-update-notice.core';

/**
 * Tells whoever runs the installation that a released Flui version fixes an
 * exploited or critical vulnerability in what runs here: once, when the first
 * such release is out, and again only after the fixed images run. A fix that
 * exists only in Flui's code is not news to them, since they act by updating.
 */
@Injectable()
export class SecurityUpdateNoticeService {
  private readonly logger = new Logger(SecurityUpdateNoticeService.name);
  private running = false;

  constructor(
    private readonly overview: SecurityOverviewService,
    private readonly alerts: AlertEventsService,
    private readonly routing: AlertRoutingService,
  ) {}

  @Cron(process.env.FLUI_SECURITY_UPDATE_CRON || '17 */6 * * *')
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.check(new Date());
    } catch (error) {
      this.logger.warn(
        `Released security fixes not checked: ${(error as Error).message}`,
      );
    } finally {
      this.running = false;
    }
  }

  async check(now: Date): Promise<void> {
    const { exposure, read } = await this.overview.releasedExposure();
    const status = securityUpdateStatus(exposure, read);
    const since = (
      await this.alerts.openEpisodes(SECURITY_UPDATE_FINGERPRINT)
    ).get(SECURITY_UPDATE_FINGERPRINT);
    if (!status || (status === 'resolved' && !since)) return;
    const transitions = await this.alerts.record([
      securityUpdateAlert(exposure, status, since ?? now, now),
    ]);
    for (const { kind, event } of transitions) {
      await this.routing.deliver(kind, event);
    }
  }
}
