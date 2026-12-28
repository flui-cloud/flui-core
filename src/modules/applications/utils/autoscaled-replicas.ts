import { ApplicationScaling } from '../interfaces/source-config.interface';

interface Scaled {
  scaling?: ApplicationScaling | null;
  replicas?: number;
  workloadKind?: string;
}

/** Copies that each keep their own data are never autoscaled, whatever the row says. */
const follows = (app: Scaled): ApplicationScaling | null =>
  app.scaling?.enabled && app.workloadKind !== 'StatefulSet'
    ? app.scaling
    : null;

function rangeFor(scaling: ApplicationScaling): { min: number; max: number } {
  if (scaling.queue) return { min: scaling.queue.min, max: scaling.queue.max };
  const min = scaling.horizontal?.min ?? scaling.minReplicas ?? 1;
  const max =
    scaling.horizontal?.max ?? scaling.maxReplicas ?? Math.max(min, 1);
  return { min, max };
}

/**
 * Why a fixed count cannot be set, or null when it can. The autoscaler would
 * undo it within seconds, so it is refused instead of accepted and lost.
 */
export function fixedCountRefusal(app: Scaled): string | null {
  const scaling = follows(app);
  if (!scaling) return null;
  if (app.replicas === 0) {
    return 'This application is stopped. Start it: autoscaling then sets how many copies run.';
  }
  const { min, max } = rangeFor(scaling);
  const signal = scaling.queue ? 'its queue' : 'its load';
  return `Autoscaling sets how many copies run, from ${min} to ${max}, following ${signal}. Change that range, or turn autoscaling off to set a fixed number.`;
}

/** How many copies a stopped application comes back with: never under its range. */
export function startingCount(app: Scaled): number {
  const before = app.replicas && app.replicas > 0 ? app.replicas : 1;
  const scaling = follows(app);
  if (!scaling) return before;
  const { min, max } = rangeFor(scaling);
  return Math.min(Math.max(before, min), Math.max(max, 1));
}
