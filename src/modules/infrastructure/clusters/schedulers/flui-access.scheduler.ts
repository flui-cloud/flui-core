import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { FluiAccessReconciler } from '../services/flui-access.reconciler';

/**
 * On a loop, like the telemetry targets: the control's addresses change
 * without anything happening to the node that has to know them. Offset from
 * the telemetry sweep so the two do not open SSH sessions to the same nodes
 * at once.
 */
@Injectable()
export class FluiAccessScheduler {
  private readonly logger = new Logger(FluiAccessScheduler.name);
  private running = false;

  constructor(private readonly reconciler: FluiAccessReconciler) {}

  @Cron(process.env.FLUI_ACCESS_RECONCILE_CRON || '15,45 * * * *')
  async tick(): Promise<void> {
    if (process.env.FLUI_ACCESS_RECONCILE === 'false' || this.running) return;
    this.running = true;
    try {
      await this.reconciler.reconcileAll();
    } catch (err) {
      this.logger.error(`[access] tick failed: ${(err as Error).message}`);
    } finally {
      this.running = false;
    }
  }
}
