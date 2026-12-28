import { Injectable } from '@nestjs/common';
import type { Observation } from '../../action-cycle/commands/command-observer.service';
import type {
  OutcomeProbe,
  OutcomeQuestion,
} from '../../action-cycle/commands/outcome-probe';
import type { RedeployPlatformComponentResponseDto } from './dto/platform-components.dto';
import { PlatformComponentsService } from './services/platform-components.service';

/** Listed as skipped although nothing went wrong: these have nothing to restart. */
const NOTHING_TO_RESTART = '(not restartable)';

/** The restart is only asked for by the route; the cluster carries it out after the answer. */
@Injectable()
export class ComponentRestartProbe implements OutcomeProbe {
  constructor(private readonly components: PlatformComponentsService) {}

  async look({ args, result }: OutcomeQuestion): Promise<Observation> {
    const answer = (result ??
      {}) as Partial<RedeployPlatformComponentResponseDto>;
    const refused = (answer.skippedResources ?? []).filter(
      (entry) => !entry.endsWith(NOTHING_TO_RESTART),
    );
    const missing = answer.missingResources ?? [];
    if (answer.restartedResources?.length === 0) {
      return {
        state: 'failed',
        reason: 'not_restarted',
        says: `Nothing was restarted. ${problems(refused, missing)}`.trim(),
      };
    }
    const parts = (
      await this.components.readWorkloads(
        args?.params.clusterId,
        args?.params.componentKey,
      )
    ).filter(
      ({ id }) =>
        !answer.restartedResources || answer.restartedResources.includes(id),
    );
    const done = parts.filter(({ kind, resource }) =>
      restarted(kind, resource),
    );
    const observed = { parts: parts.length, restarted: done.length };
    if (done.length < parts.length) {
      return {
        state: 'waiting',
        observed,
        says: `Restarting: ${done.length} of ${parts.length} parts are back.`,
      };
    }
    return refused.length + missing.length > 0
      ? {
          state: 'failed',
          reason: 'partly_done',
          observed,
          says: `Only a part of it was restarted. ${problems(refused, missing)}`,
        }
      : {
          state: 'succeeded',
          observed,
          says: 'It was restarted and is running.',
        };
  }
}

function problems(refused: string[], missing: string[]): string {
  return [
    refused.length > 0 ? `Refused: ${refused.join('; ')}.` : '',
    missing.length > 0 ? `Not installed: ${missing.join(', ')}.` : '',
  ]
    .filter(Boolean)
    .join(' ');
}

/** Every copy is on the newest version, and none of the old ones is left. */
export function restarted(kind: string, resource: any): boolean {
  const status = resource?.status;
  if (!status) return false;
  const count = (value: unknown): number => Number(value ?? 0);
  if (count(status.observedGeneration) < count(resource.metadata?.generation)) {
    return false;
  }
  if (kind === 'DaemonSet') {
    const wanted = count(status.desiredNumberScheduled);
    return (
      count(status.updatedNumberScheduled) >= wanted &&
      count(status.numberReady) >= wanted
    );
  }
  const wanted = Number(resource.spec?.replicas ?? 1);
  return (
    count(status.updatedReplicas) >= wanted &&
    count(status.readyReplicas) >= wanted &&
    count(status.replicas) <= count(status.updatedReplicas)
  );
}
