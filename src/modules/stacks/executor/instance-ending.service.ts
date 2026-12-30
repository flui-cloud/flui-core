import { Injectable, Logger, Optional } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import type { IncomingAlert } from '../../observability/services/alert-events.service';
import { StackInstanceEntity } from '../entities/stack-instance.entity';

export const INSTANCE_ENDING_ALERT = 'FluiTemporaryInstanceEnding';
const PREFIX = 'instance-ending:';
const LONGEST_NOTICE_MS = 24 * 3_600_000;

/** A day before the end, or the last quarter of a life shorter than four days. */
export function noticeAt({
  createdAt,
  expiresAt,
}: Pick<StackInstanceEntity, 'createdAt' | 'expiresAt'>): Date {
  const life = expiresAt.getTime() - createdAt.getTime();
  return new Date(expiresAt.getTime() - Math.min(LONGEST_NOTICE_MS, life / 4));
}

/**
 * Tells whoever asked for an instance that it is about to go, once for each
 * end it has: extending it closes the notice, and the new end has its own.
 */
@Injectable()
export class InstanceEndingService {
  private readonly logger = new Logger(InstanceEndingService.name);

  constructor(@Optional() private readonly moduleRef?: ModuleRef) {}

  /** `wanted` are all the instances nobody is removing, and `earlier` those that go before their own end. */
  async tell(
    wanted: StackInstanceEntity[],
    now = new Date(),
    earlier: ReadonlyMap<string, Date> = new Map(),
  ): Promise<void> {
    const { AlertEventsService } = await import(
      '../../observability/services/alert-events.service'
    );
    const { AlertRoutingService } = await import(
      '../../observability/services/alert-routing.service'
    );
    const events = this.moduleRef?.get(AlertEventsService, { strict: false });
    const routing = this.moduleRef?.get(AlertRoutingService, { strict: false });
    if (!events || !routing) return;

    const open = await events.openEpisodes(PREFIX);
    for (const instance of wanted) {
      const { id, requestedBy, createdAt, expiresAt } = instance;
      const goes = earlier.get(id) ?? expiresAt;
      const at = noticeAt({ createdAt, expiresAt: goes });
      const told = open.get(PREFIX + id);
      if (told?.getTime() === at.getTime()) {
        open.delete(PREFIX + id);
        continue;
      }
      if (!requestedBy || at > now || goes <= now) continue;
      const transitions = await events.record([noticeOf(instance, goes, at)]);
      for (const { kind, event } of transitions) {
        await routing.deliver(kind, event, { ownerUserId: requestedBy });
      }
      this.logger.log(`Told ${requestedBy} that instance ${id} is ending`);
    }
    // What is left was extended or removed: closed without telling anybody.
    for (const [fingerprint, startsAt] of open) {
      await events.record([
        {
          fingerprint,
          startsAt,
          status: 'resolved',
          endsAt: now,
          alertname: INSTANCE_ENDING_ALERT,
          severity: 'warning',
          fluiKind: 'instance',
          labels: { alertname: INSTANCE_ENDING_ALERT },
          annotations: { summary: 'The temporary instance is not ending now' },
        },
      ]);
    }
  }
}

function noticeOf(
  { id, code, origin, expiresAt }: StackInstanceEntity,
  goes: Date,
  startsAt: Date,
): IncomingAlert {
  const end = `${goes.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
  return {
    fingerprint: PREFIX + id,
    startsAt,
    endsAt: null,
    status: 'firing',
    alertname: INSTANCE_ENDING_ALERT,
    severity: 'warning',
    fluiKind: 'instance',
    labels: {
      alertname: INSTANCE_ENDING_ALERT,
      instance: code,
      via: origin.via,
    },
    annotations: {
      summary:
        goes < expiresAt
          ? `The pull request of the temporary instance ${code} is closed, so the instance is removed with its data on ${end}. Reopen the pull request before then to keep it.`
          : `The temporary instance ${code} is removed with its data on ${end}. Extend it to keep it longer.`,
    },
  };
}
