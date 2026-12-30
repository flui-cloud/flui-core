import Ajv from 'ajv';
import type { FluiValidationWarning } from '@flui-cloud/spec';
import { applicationInitSchema } from './application-init.schema';

/** When a step runs: on new data, on a copy of real data, or before another version starts. */
export type InitOccasion = 'empty' | 'restored' | 'update';

export interface InitFile {
  service: string;
  file: string;
}

/** One step that prepares the data of a copy of a stack: it has one of `run`, `sql` and `load`. */
export interface InitStep {
  name: string;
  run?: string;
  sql?: InitFile;
  load?: InitFile;
  on: InitOccasion[];
  required?: boolean;
  verify?: { service?: string; sql: string; expect: string };
  anonymizes?: boolean;
  onFailure?: 'stop' | 'keep';
  repeatable?: boolean;
}

export const INIT_NOT_RUN: FluiValidationWarning = {
  path: '/init',
  message:
    'its steps run only in a temporary instance of a stack, or in a permanent copy while it is made with real data. Here none of them is run.',
};

/** What a deploy says of the steps it does not run. */
export const initNotice = (manifest?: object): string[] =>
  (manifest as { init?: InitStep[] })?.init?.length
    ? [`init: ${INIT_NOT_RUN.message}`]
    : [];

const check = new Ajv({ allErrors: true, strict: false }).compile(
  applicationInitSchema,
);

/** Takes `init` out of a manifest, for a package that does not know it yet, and says what is wrong with it. */
export function takeInit(parsed: unknown): {
  rest: unknown;
  init?: InitStep[];
  errors: string[];
} {
  if (!parsed || typeof parsed !== 'object' || !('init' in parsed)) {
    return { rest: parsed, errors: [] };
  }
  const { init, ...rest } = parsed as { init: unknown; kind?: string };
  // Only an application has one: the package refuses it anywhere else.
  if (rest.kind !== 'Application') return { rest: parsed, errors: [] };
  if (!check(init)) {
    const errors = (check.errors ?? []).map(
      (e) => `/init${e.instancePath}: ${e.message}`,
    );
    return { rest, errors: [...new Set(errors)] };
  }
  const steps = init as InitStep[];
  const names = steps.map((s) => s.name);
  const twice = names.flatMap((name, i) =>
    names.indexOf(name) === i
      ? []
      : [
          `/init/${i}/name: "${name}" is used twice. Give each step its own name.`,
        ],
  );
  return { rest, init: steps, errors: twice };
}
