import type { PromotionPreview } from './promotion-view';
import type { CliAppService } from './services/cli-app.service';
import type { Stack } from './stack-client';
import type { InstanceDetail } from './stack-copy-client';

type Releases = Pick<CliAppService, 'getPromotionPreview' | 'promote'>;

export interface ComponentRelease {
  component: string;
  fromApplicationId: string;
  applicationId: string;
  preview: PromotionPreview;
}

export interface ReleaseOutcome {
  component: string;
  applicationId: string;
  operationId: string | null;
  error: string | null;
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * What of the instance is another version than the stack runs now, or the
 * components named. `unknown`: their exact image is not on record, so nothing
 * says that they differ.
 */
export async function releasesOf(
  api: Releases,
  instance: InstanceDetail,
  stack: Stack,
  asked: string[] = [],
): Promise<{ releases: ComponentRelease[]; unknown: string[] }> {
  const permanent = stack.components.flatMap((c) => c.applications);
  for (const name of asked) {
    if (!instance.components.some((c) => same(c.name, name))) {
      throw new Error(
        `${instance.name} has no component "${name}". It has ${instance.components.map((c) => c.name).join(', ')}.`,
      );
    }
  }
  const releases: ComponentRelease[] = [];
  const unknown: string[] = [];
  for (const { name, applicationId: from } of instance.components) {
    if (asked.length && !asked.some((a) => same(a, name))) continue;
    const to = permanent.find((a) => a.componentName === name);
    if (!to) {
      if (!asked.length) continue;
      throw new Error(
        `${stack.name} has no component "${name}" to release it on, or you may not see it.`,
      );
    }
    const preview = await api.getPromotionPreview(to.id, from);
    const digest = preview.from.version?.digest;
    if (digest && digest === preview.to.version?.digest) continue;
    if (!digest && !asked.length) {
      unknown.push(name);
      continue;
    }
    releases.push({
      component: name,
      fromApplicationId: from,
      applicationId: to.id,
      preview,
    });
  }
  return { releases, unknown };
}

/** One after the other, up to the first that is refused: the rest is left as it is, and said. */
export async function releaseEach(
  api: Releases,
  releases: ComponentRelease[],
  accepted: boolean,
): Promise<ReleaseOutcome[]> {
  const done: ReleaseOutcome[] = [];
  let stopped: string | null = null;
  for (const release of releases) {
    const { component, applicationId, fromApplicationId, preview } = release;
    let operationId: string | null = null;
    let error: string | null = stopped && 'Not asked for.';
    if (!stopped) {
      const { version } = preview.from;
      try {
        const operation = await api.promote(applicationId, fromApplicationId, {
          revisionNumber: version.revisionNumber,
          digest: version.digest,
          ...(preview.confirmation && { acceptUnknownBuildValues: accepted }),
        });
        operationId = operation.id;
      } catch (err) {
        error = (err as Error).message;
        stopped = component;
      }
    }
    done.push({ component, applicationId, operationId, error });
  }
  return done;
}
