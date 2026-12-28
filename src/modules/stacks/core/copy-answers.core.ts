import type {
  CopyAnswer,
  CopyAnswers,
  PlannedVariable,
  PlannedComponent,
  CopyRemap,
} from './copy-remap.types';
import { nameFor } from './copy-shared.core';
import { holesOf } from './copy-text.core';
import type { CopyVariable } from './copy-variables.core';
import { type DataKey, dataKeysOf } from './data-keys.core';
import {
  CopyRefusal,
  SnapshotComponent,
  StackSnapshot,
  jobSetting,
} from './stack-snapshot.core';

function answerFor(
  answers: CopyAnswers,
  component: SnapshotComponent,
  variable: string,
): CopyAnswer | undefined {
  for (const name of [component.label, component.name]) {
    const own = new Map(Object.entries(answers)).get(name) ?? {};
    const answer = new Map(Object.entries(own)).get(variable);
    if (answer) return answer;
  }
  return undefined;
}

const HAS_ITS_OWN =
  'The copy has a value of its own for it, so it cannot take the one of the original. Give it a value or leave it out.';

/** Why the value of the source cannot be taken along; null when it can. */
function cannotCarry(v: CopyVariable, isDataKey: boolean): string | null {
  // Drawn anew, it could not read data that is copied.
  if (v.draws && isDataKey) return null;
  if (!v.original)
    return v.asIs && typeof v.text === 'string' ? null : HAS_ITS_OWN;
  const { why, shut } = v.original;
  if (why === 'waiting') {
    return 'It has no value in the original either. Give it one or leave it out.';
  }
  if (why === 'shared') {
    return 'It is read from a service the stack shares, whose passwords are not given to copies. Give it a value or leave it out.';
  }
  if (shut === 'elsewhere') {
    return 'The original reads it from a secret that Flui does not keep, so its value cannot be taken along. Give it a value or leave it out.';
  }
  return shut === 'sealed'
    ? 'Its value in the original can no longer be read. Give it a value or leave it out.'
    : null;
}

/** Commands and files are copied whole, so an address outside is either confirmed or in the way. */
export function planOutside(remap: CopyRemap, answers: CopyAnswers): void {
  for (const { source } of remap.components) {
    const jobs = new Set(source.jobs.map((j) => jobSetting(j.name)));
    for (const field of source.outside) {
      const answer = answerFor(answers, source, field);
      if (answer?.use === 'source') continue;
      if (answer) {
        remap.refused.push({
          component: source.label,
          field,
          reason:
            'It can only be kept as it is. Change it in the original first, or in the copy afterwards.',
        });
        continue;
      }
      remap.toConfirm.push({
        component: source.label,
        field,
        variable: null,
        required: !jobs.has(field),
      });
    }
  }
}

export function planVariables(
  snapshot: StackSnapshot,
  remap: CopyRemap,
  answers: CopyAnswers,
): void {
  new VariablePlan(snapshot, remap, answers).make();
}

/** What each variable of the copy is given, in the order they need each other. */
class VariablePlan {
  private readonly dataKeys: DataKey[];
  private readonly states = new Map<CopyVariable, PlannedVariable>();

  constructor(
    private readonly snapshot: StackSnapshot,
    private readonly remap: CopyRemap,
    private readonly answers: CopyAnswers,
  ) {
    this.dataKeys = dataKeysOf(snapshot);
  }

  make(): void {
    for (const component of this.remap.components) {
      const { source } = component;
      component.variables = source.variables.map((v) =>
        this.planned(component, v),
      );
      this.addAsked(component);
      this.refuseUncopied(component);
    }
  }

  /** What was answered for and is not one of its variables. */
  private addAsked(component: PlannedComponent): void {
    const { source } = component;
    const asked = Object.keys({
      ...this.answers[source.name],
      ...this.answers[source.label],
    });
    for (const name of asked) {
      if (source.variables.some((v) => v.name === name)) continue;
      if (source.outside.includes(name)) continue;
      const answer = answerFor(this.answers, source, name);
      if (answer.use === 'value' && answer.adds) {
        component.variables.push({
          name,
          secret: false,
          text: '',
          state: 'ready',
          answer,
        });
        continue;
      }
      this.remap.refused.push({
        component: source.label,
        field: `variable ${name}`,
        reason: 'The component has nothing with this name to answer for.',
      });
    }
  }

  private refuseUncopied({ source, variables }: PlannedComponent): void {
    for (const v of variables) {
      if (v.linked && !this.plannedOf(v.linked.app, v.linked.key)) {
        const kept = this.remap.components.some(
          (c) => c.source.applicationId === v.linked.app,
        );
        // A block writes some of its secrets itself, without a variable.
        if (kept) continue;
        this.remap.refused.push(
          missing(source, `variable ${v.name}`, this.labelOf(v.linked.app)),
        );
      }
    }
  }

  private labelOf(app: string): string {
    return (
      this.snapshot.names.apps.find((a) => a.id === app)?.label ?? 'something'
    );
  }

  private isDataKey(app: string, { name }: CopyVariable): boolean {
    return this.dataKeys.some(
      (k) => k.applicationId === app && k.variable === name,
    );
  }

  private plannedOf(app: string, name: string) {
    const component = this.remap.components.find(
      (c) => c.source.applicationId === app,
    );
    const variable = component?.source.variables.find((v) => v.name === name);
    return variable && { component, variable };
  }

  private ready(app: string, name: string): boolean {
    const found = this.plannedOf(app, name);
    return (
      !!found && this.planned(found.component, found.variable).state === 'ready'
    );
  }

  private planned(
    component: PlannedComponent,
    variable: CopyVariable,
  ): PlannedVariable {
    const before = this.states.get(variable);
    if (before) return before;
    // Seen again on the way to itself, it has no value.
    this.states.set(variable, { ...variable, state: 'pending' });
    const result = this.decide(component, variable);
    this.states.set(variable, result);
    return result;
  }

  private decide(
    component: PlannedComponent,
    v: CopyVariable,
  ): PlannedVariable {
    const { source } = component;
    const where = { component: source.label, variable: v.name };
    const answer = answerFor(this.answers, source, v.name);
    if (answer?.use === 'value') {
      return { ...v, state: 'ready', answer };
    }
    if (answer?.use === 'nothing') return { ...v, state: 'dropped', answer };
    const refusal =
      answer && cannotCarry(v, this.isDataKey(source.applicationId, v));
    if (refusal) {
      this.remap.refused.push({
        component: source.label,
        field: `variable ${v.name}`,
        reason: refusal,
      });
      return { ...v, state: 'pending' };
    }
    if (v.draws && answer) {
      this.remap.carriesSourceKeys = true;
      return { ...v, state: 'ready', answer };
    }
    if (v.draws) return this.drawn(source, v);
    if (v.linked) return this.linked(v);
    if (v.original) return this.ofOriginal(source, v, answer);
    if (v.asIs && !answer) this.remap.copiedAsIs.push(where);
    return this.written(source, v);
  }

  private drawn(source: SnapshotComponent, v: CopyVariable): PlannedVariable {
    const of = 'of' in v.draws ? v.draws.of : null;
    if (of && !this.ready(source.applicationId, of)) {
      return { ...v, state: 'pending' };
    }
    this.remap.generated.push({ component: source.label, variable: v.name });
    return { ...v, state: 'ready' };
  }

  private linked(v: CopyVariable): PlannedVariable {
    const target = this.plannedOf(v.linked.app, v.linked.key);
    if (target && !this.ready(v.linked.app, v.linked.key)) {
      return { ...v, state: 'pending' };
    }
    return { ...v, state: 'ready' };
  }

  private ofOriginal(
    source: SnapshotComponent,
    v: CopyVariable,
    answer: CopyAnswer | undefined,
  ): PlannedVariable {
    const { why } = v.original;
    if (answer) {
      if (why !== 'address') this.remap.carriesSourceKeys = true;
      return { ...v, state: 'ready', answer };
    }
    if (why === 'address') {
      this.remap.toConfirm.push({
        component: source.label,
        variable: v.name,
        field: `variable ${v.name}`,
        required: false,
      });
    } else
      this.remap.needed.push({
        component: source.label,
        variable: v.name,
        why,
      });
    return { ...v, state: 'pending' };
  }

  private written(source: SnapshotComponent, v: CopyVariable): PlannedVariable {
    const holes = holesOf(v.text ?? '');
    if (holes.some((h) => h.put === 'address' && !nameFor(this.remap, h))) {
      this.remap.afterAddress.push({
        component: source.label,
        variable: v.name,
      });
      return { ...v, state: 'pending' };
    }
    const complete = holes.every((h) =>
      h.put === 'variable'
        ? this.ready(h.app, h.variable)
        : !!nameFor(this.remap, h),
    );
    return { ...v, state: complete ? 'ready' : 'pending' };
  }
}

export const missing = (
  source: SnapshotComponent,
  field: string,
  name: string,
): CopyRefusal => ({
  component: source.label,
  field,
  reason: `It uses "${name}", which cannot be copied.`,
});
