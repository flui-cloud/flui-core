import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { NetworkHistoryService } from '../services/network-history.service';

@Injectable()
export class NetworkHistoryScheduler {
  private readonly logger = new Logger(NetworkHistoryScheduler.name);
  private running = false;

  constructor(private readonly history: NetworkHistoryService) {}

  @Cron(process.env.FLUI_NETWORK_HISTORY_CRON || '20 */15 * * * *')
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.history.sweep();
    } catch (error: any) {
      this.logger.error(
        `[network-speed] sweep failed: ${error?.message ?? error}`,
      );
    } finally {
      this.running = false;
    }
  }
}
