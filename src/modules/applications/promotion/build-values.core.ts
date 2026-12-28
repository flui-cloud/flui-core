import { readUntrustedYaml } from '../../../common/utils/untrusted-yaml.util';
import { byCodeUnit } from '../../../common/utils/by-code-unit.util';

/** Whether a build put values of one environment inside the image. Names only, never values. */
export type BuildValues =
  | { state: 'none' }
  | { state: 'present'; names: string[] }
  | { state: 'unknown'; reason: string };

interface Step {
  name?: string;
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
}

const BUILD_STEP = 'docker/build-push-action@';
const PLAIN_STEP =
  /^(actions\/(checkout|setup-[a-z-]+|cache)|docker\/(setup-buildx|setup-qemu|login|metadata)-action)@/;
const FLUI_REPORT = /^Notify Flui\b/;
const PASSED_AS_SECRETS = ['secrets', 'secret-envs', 'secret-files'];
const NAME = /^[A-Za-z_]\w*$/;

const CHANGED_BY_HAND =
  'the workflow that built it has steps Flui did not write';

/**
 * Reads it from the workflow at the commit the image was built from. Only one
 * made of the steps Flui writes can be vouched for: any other step may have
 * left a value in the image without saying so.
 */
export function buildValuesIn(workflow: string): BuildValues {
  let steps: Step[] | null;
  try {
    steps = stepsOf(readUntrustedYaml(workflow));
  } catch {
    steps = null;
  }
  const builds =
    steps?.filter((s) => (s.uses ?? '').startsWith(BUILD_STEP)) ?? [];
  if (!steps || !builds.length) {
    return unknown('the workflow that built it cannot be read');
  }

  const names = new Set<string>();
  let unsure = !steps.every(isKnown);
  for (const { with: options = {} } of builds) {
    if (PASSED_AS_SECRETS.some((key) => options[key])) unsure = true;
    const passed = options['build-args'];
    if (passed === undefined || passed === null) continue;
    if (typeof passed !== 'string') {
      unsure = true;
      continue;
    }
    for (const line of passed.split('\n').map((l) => l.trim())) {
      if (!line) continue;
      const name = line.split('=')[0].trim();
      if (NAME.test(name)) names.add(name);
      else unsure = true;
    }
  }
  if (names.size)
    return { state: 'present', names: [...names].sort(byCodeUnit) };
  return unsure ? unknown(CHANGED_BY_HAND) : { state: 'none' };
}

export function unknown(reason: string): BuildValues {
  return { state: 'unknown', reason };
}

function stepsOf(document: unknown): Step[] | null {
  const jobs = (document as { jobs?: Record<string, { steps?: Step[] }> })
    ?.jobs;
  if (!jobs || typeof jobs !== 'object') return null;
  const found: Step[] = [];
  for (const job of Object.values(jobs)) {
    if (!Array.isArray(job?.steps)) return null;
    found.push(...job.steps);
  }
  return found;
}

function isKnown(step: Step): boolean {
  if (step.uses)
    return step.uses.startsWith(BUILD_STEP) || PLAIN_STEP.test(step.uses);
  return FLUI_REPORT.test(step.name ?? '');
}
