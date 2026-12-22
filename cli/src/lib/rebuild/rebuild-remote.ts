import {
  PlatformRebuildView,
  RECORDED_STEPS,
} from 'src/modules/backups/utils/platform-rebuild.util';
import { BackupClient } from '../backup-client';
import type { RebuildJournal, RebuildRecord } from './rebuild-record';

/** The rebuild as the new installation records it. */
export interface RebuildOnInstallation {
  current(): Promise<PlatformRebuildView | null>;
  report(operationId: string, step: string, error?: string): Promise<unknown>;
}

/**
 * Records on the installation the steps done here that it does not have yet.
 * Before sign-in the installation does not know this computer, so a refusal is
 * expected and left for the next run.
 */
export async function reportDoneSteps(
  installation: RebuildOnInstallation,
  record: RebuildRecord,
): Promise<PlatformRebuildView | null> {
  let view: PlatformRebuildView | null;
  try {
    view = await installation.current();
  } catch {
    return null;
  }
  if (!view || view.completed) return view;
  for (const step of RECORDED_STEPS) {
    const onInstallation = view.steps.find((s) => s.id === step)?.done;
    if (record.steps[step] && !onInstallation) {
      view = (await installation
        .report(view.operationId, step)
        .catch(() => view)) as PlatformRebuildView;
    }
  }
  return view;
}

export async function reportFailedStep(
  installation: RebuildOnInstallation,
  step: string,
  error: string,
): Promise<void> {
  if (!(RECORDED_STEPS as readonly string[]).includes(step)) return;
  try {
    const view = await installation.current();
    if (view && !view.completed) {
      await installation.report(view.operationId, step, error);
    }
  } catch {
    /* the installation is not reachable from here yet; the local record keeps the step */
  }
}

/**
 * Takes over, on this computer, a rebuild the installation records: every step
 * it has done is noted here, with what later steps need.
 */
export function adoptRebuild(
  journal: RebuildJournal,
  view: PlatformRebuildView,
  profile: string,
): RebuildRecord {
  const record = journal.start(
    new Date(view.startedAt ?? Date.now()),
    view.rebuildId,
  );
  for (const step of view.steps.filter((s) => s.done)) {
    journal.note(step.id, adoptedFacts(step.id, view, profile), {
      now: step.at ? new Date(step.at) : undefined,
    });
  }
  return journal.read(record.id) ?? record;
}

/** What the steps after the adopted ones read from it. */
function adoptedFacts(
  step: string,
  view: PlatformRebuildView,
  profile: string,
): Record<string, string> {
  switch (step) {
    case 'open':
      return { installation: view.lostClusterId };
    case 'create':
      return view.newClusterId
        ? { profile, clusterId: view.newClusterId }
        : { profile };
    case 'apply':
      return { installation: view.lostClusterId, operation: view.operationId };
    default:
      return {};
  }
}

/** The new installation, once there is one: it records the steps from apply onwards. */
export function installationOf(
  record: RebuildRecord,
): RebuildOnInstallation | null {
  const profile = record.steps.create?.facts?.profile;
  if (!profile || !record.steps.apply) return null;
  try {
    const client = BackupClient.fromConfig(profile);
    return {
      current: () => client.platformRebuild(),
      report: (id, step, error) => client.reportRebuildStep(id, step, error),
    };
  } catch {
    return null;
  }
}
