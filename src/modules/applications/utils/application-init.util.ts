import type {
  ApplicationInitStep,
  FluiValidationWarning,
} from '@flui-cloud/spec';

/** One step that prepares the data of a copy of a stack. */
export type InitStep = ApplicationInitStep;
/** When a step runs: on new data, on a copy of real data, or before another version starts. */
export type InitOccasion = InitStep['on'][number];
export type InitFile = NonNullable<InitStep['sql']>;

export const INIT_NOT_RUN: FluiValidationWarning = {
  path: '/init',
  message:
    'its steps run only in a temporary instance of a stack, or in a permanent copy while it is made with real data. Here none of them is run.',
};

/** What a deploy says of the steps it does not run. */
export const initNotice = (manifest?: object): string[] =>
  (manifest as { init?: InitStep[] } | undefined)?.init?.length
    ? [`init: ${INIT_NOT_RUN.message}`]
    : [];
