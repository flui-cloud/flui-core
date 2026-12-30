import { ApplicationEntity } from '../../../applications/entities/application.entity';
import type { InitStep } from '../../../applications/utils/application-init.util';
import { DataKey, DataKeyUse, dataKeysOf } from '../../core/data-keys.core';
import type {
  SnapshotComponent,
  StackSnapshot,
} from '../../core/stack-snapshot.core';
import { type CopyNote, noteOf } from '../../core/copy-notes.core';
import { StepPlan, occasionIn } from '../instance-data.core';
import {
  type RealDataAsk,
  type RealDataTarget,
  isFor,
} from './real-data-target.core';
import { ForeseenRealData } from './real-data.core';

const VARIABLE = /^[A-Za-z_]\w*$/;

/** The keys what is copied is read with, and what the copy is given of each. */
export function keysOf(
  { snapshot, made }: RealDataTarget,
  { dataKeys = [] }: RealDataAsk,
  known: DataKey[],
  taken: SnapshotComponent[],
  sources: ApplicationEntity[],
  plans: Map<string, StepPlan>,
  refuse: (component: string, reason: string, field?: string) => void,
): ForeseenRealData['keys'] {
  for (const asked of dataKeys) {
    if (known.some(isFor(asked))) continue;
    const ofEmpty = dataKeysOf(snapshot).some(isFor(asked));
    if (ofEmpty && asked.use === 'new') continue;
    refuse(
      asked.component,
      ofEmpty
        ? 'What it protects starts empty in the copy, so the copy needs no key of the original.'
        : 'It is not a variable that holds a key of the data, as far as Flui can tell.',
      `variable ${asked.variable}`,
    );
  }
  return known.map((key) => {
    const carried = made?.carries.some((c) => isFor(c)(key));
    const settled: DataKeyUse = carried ? 'original' : 'new';
    const use = dataKeys.find((asked) => isFor(asked)(key))?.use ?? settled;
    const field = `variable ${key.variable}`;
    if (made && use !== settled && !(use === 'reencrypt' && !carried)) {
      refuse(
        key.component,
        carried
          ? 'This copy was made with the key of the original. Make a new one to have another.'
          : 'This copy was made with a key of its own. Make a new one to use that of the original.',
        field,
      );
    }
    if (use === 'reencrypt') {
      const component = snapshot.components.find(
        (c) => c.applicationId === key.applicationId,
      );
      const plan = plans.get(key.applicationId);
      const steps = restoredBy(snapshot, component, plan, taken);
      const why = whyNotAgain(key, sources, steps);
      if (why) refuse(key.component, why, field);
    }
    return { ...key, use };
  });
}

/** Of those it was given when it was made, the ones nothing of what is copied now needs. */
export const keptWithout = (
  { made }: RealDataTarget,
  keys: DataKey[],
): CopyNote[] =>
  (made?.carries ?? [])
    .filter((carried) => !keys.some(isFor(carried)))
    .map(({ component, variable }) =>
      noteOf(
        'keys_of_original',
        `The copy keeps the ${variable} of "${component}" of the original, which it was given when it was made: whoever reads the copy can read what it protects. It keeps it until it is removed, though what it is for starts empty now.`,
      ),
    );

/** The steps of a component that run on data that is copied. */
const restoredBy = (
  snapshot: StackSnapshot,
  component: SnapshotComponent,
  plan: StepPlan | undefined,
  taken: SnapshotComponent[],
): InitStep[] =>
  (plan?.steps ?? []).filter(
    (s) =>
      s.on.includes('restored') &&
      occasionIn(s, component, snapshot, (c) => taken.includes(c)) ===
        'restored',
  );

/** Why the data cannot be written again with a new key; null when it can. */
function whyNotAgain(
  { applicationId, variable }: DataKey,
  sources: ApplicationEntity[],
  steps: InitStep[],
): string | null {
  if (!steps.some((s) => s.run)) {
    return 'Its flui.yaml has no command that would run on the copied data, on `restored`, so nothing would write its data again with the new key.';
  }
  if (!VARIABLE.test(variable)) {
    return 'Its name cannot be given to a command.';
  }
  const v = sources
    .find((a) => a.id === applicationId)
    ?.env?.find((e) => e.name === variable);
  return v?.value && !v.pending && !v.externalSecretRef
    ? null
    : 'Flui does not keep its value in the original, so a command cannot be given it.';
}
