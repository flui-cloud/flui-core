import type { ApplicationEntity } from '../../applications/entities/application.entity';
import { ApplicationSourceType } from '../../applications/enums/application-source-type.enum';
import type { CopyAnswers } from './copy-remap.core';
import { holesOf, textsIn } from './copy-text.core';
import type { CopyVariable } from './copy-variables.core';
import {
  CopyRefusal,
  GATEWAY,
  SnapshotComponent,
  StackSnapshot,
  jobSetting,
  settingAt,
} from './stack-snapshot.core';

/** An instance that runs code of another repository. */
export interface ForkCopy {
  /** What its own flui.yaml declares, by each component that is built from it. */
  declared: Record<string, Record<string, string>>;
  /** How its own flui.yaml says it is started and looked after. */
  runs?: Record<string, ForkRun>;
}

export type ForkRun = Partial<
  Pick<ApplicationEntity, 'startCommand' | 'healthProbe'>
>;

type Configuration = Pick<
  ApplicationEntity,
  | 'configFiles'
  | 'companions'
  | 'sourceType'
  | 'startCommand'
  | 'command'
  | 'healthProbe'
  | 'labels'
>;

/**
 * The stack without what the code of another repository must not be given: the
 * values somebody wrote in it, what it shares, its files and its jobs. Taken
 * out before anything is recorded, so nothing later can put it back. What a
 * component goes without is said, and never made up.
 */
export function forkSnapshot(
  whole: StackSnapshot,
  { declared, runs = {} }: ForkCopy,
  asked: CopyAnswers = {},
): { snapshot: StackSnapshot; answers: CopyAnswers; left: string[] } {
  const refused: CopyRefusal[] = [];
  const left: string[] = [];
  const answers: CopyAnswers = {};
  const components = whole.components.map((source): SnapshotComponent => {
    const { label, applicationId } = source;
    const { sourceType, ...settings } = source.configuration as Configuration;
    const values = declared[label];
    if (sourceType === ApplicationSourceType.GIT_BUILD && !values) {
      refused.push({
        component: label,
        field: 'version',
        reason:
          'It is not built from this pull request, and its own image is not run beside code of another repository.',
      });
    }
    const variables = source.variables.map((v) =>
      isOfSource(v) ? heldFrom(applicationId, v) : v,
    );
    const given = answersFor(variables, values ?? {}, asked[label]);
    if (Object.keys(given).length) answers[label] = given;

    const dropped = new Set(source.jobs.map((j) => jobSetting(j.name)));
    if (source.addresses.some((a) => a.gateway)) dropped.add(GATEWAY);
    const configuration: Configuration = { sourceType, ...settings };
    // What the catalog writes is the same for everybody.
    if (!source.install) {
      takeOutOwn(source, runs[label], configuration, dropped);
    }
    left.push(...[...dropped].map((what) => `${what} of "${label}"`));
    refused.push(...sharedUsesIn(label, configuration));
    return {
      ...source,
      configuration,
      variables,
      jobs: [],
      addresses: source.addresses.map((a) => ({ ...a, gateway: null })),
      outside: source.outside.filter((field) => !dropped.has(field)),
    };
  });
  return {
    snapshot: {
      ...whole,
      components,
      shared: [],
      refused: [...whole.refused, ...refused],
    },
    answers,
    left,
  };
}

/** What somebody wrote for this component, out of `configuration` and into `dropped`. */
function takeOutOwn(
  source: SnapshotComponent,
  run: ForkRun | undefined,
  configuration: Configuration,
  dropped: Set<string>,
): void {
  const settings = source.configuration as Configuration;
  if (settings.configFiles?.length) {
    settings.configFiles.forEach((_, i) =>
      dropped.add(settingAt(['configFiles', String(i)], source)),
    );
    configuration.configFiles = [];
  }
  if (settings.companions) {
    dropped.add(settingAt(['companions'], source));
    configuration.companions = null;
  }
  const { startCommand, healthProbe } = run ?? {};
  if ((settings.startCommand || settings.command) && !startCommand) {
    dropped.add(settingAt(['startCommand'], source));
  }
  const checked = (settings.healthProbe?.type ?? 'none') !== 'none';
  if (checked && (healthProbe?.type ?? 'none') === 'none') {
    dropped.add(settingAt(['healthProbe'], source));
  }
  const labels = Object.entries(settings.labels ?? {});
  const ofFlui = labels.filter(([key]) => key.startsWith('flui.cloud/'));
  for (const [key] of labels) {
    if (!key.startsWith('flui.cloud/')) {
      dropped.add(settingAt(['labels', key], source));
    }
  }
  Object.assign(configuration, {
    startCommand: startCommand ?? null,
    command: null,
    healthProbe: healthProbe ?? { type: 'none' },
    labels: Object.fromEntries(ofFlui),
  });
}

function sharedUsesIn(
  component: string,
  configuration: Configuration,
): CopyRefusal[] {
  const refused: CopyRefusal[] = [];
  for (const { path, text } of textsIn(configuration)) {
    for (const hole of holesOf(text)) {
      if (hole.put !== 'shared') continue;
      refused.push({
        component,
        field: settingAt(path, { configuration }),
        reason: `It uses "${hole.dependency}", which the stack shares, and code of another repository is not let near it.`,
      });
    }
  }
  return refused;
}

const isOfSource = ({ asIs, text, original }: CopyVariable): boolean =>
  !!asIs ||
  original?.why === 'address' ||
  holesOf(text ?? '').some((h) => h.put === 'shared');

const heldFrom = (
  applicationId: string,
  { name, secret, source }: CopyVariable,
): CopyVariable => ({
  name,
  secret,
  ...(source ? { source } : {}),
  original: { applicationId, variable: name, why: 'fork' },
});

/** What `environments.preview` sets, then what the file declares where nothing else gives a value. */
function answersFor(
  variables: CopyVariable[],
  declared: Record<string, string>,
  asked: CopyAnswers[string] = {},
): CopyAnswers[string] {
  const missing = Object.entries(declared).filter(([name, value]) => {
    const known = variables.find((v) => v.name === name);
    return (!known || known.original) && !value.includes('{{');
  });
  return {
    ...Object.fromEntries(
      missing.map(([name, value]) => [
        name,
        { use: 'value' as const, value, adds: true as const },
      ]),
    ),
    ...Object.fromEntries(
      Object.entries(asked).filter(([, answer]) => answer.use === 'value'),
    ),
  };
}
