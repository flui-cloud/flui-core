import { DataRun, InstanceData, savingWords } from './instance-data.core';

export const SAVE_CUT_SHORT =
  'All its data is as it was: saving it only reads it. Try again to start what was stopped and to save it once more.';

export const said = (
  { kind, label, step }: DataRun,
  data: InstanceData,
): string => {
  if (kind === 'look') return 'its data to be measured';
  if (kind === 'save') return savingWords(data);
  if (kind === 'restore') return 'the saved data to be put back';
  if (kind === 'copy') return `the data of "${label}" to be copied`;
  if (kind === 'settings') return `the settings of "${label}" to be set`;
  return `the step "${step}" of "${label}"`;
};

export const whatHappened = ({ kind, step, reason }: DataRun): string => {
  if (kind === 'copy')
    return `The data of the original was not copied. ${reason}`;
  return kind === 'verify'
    ? `The step "${step}" ended, and its check did not pass.`
    : `The step "${step}" did not succeed. ${reason}`;
};

const whatRuns = ({ on, kept }: DataRun): string => {
  if (on !== 'update') return 'What needs this data was not started.';
  return kept
    ? 'The version that was running still runs, as its flui.yaml asks.'
    : 'What uses this data stays stopped, and the version before is not started again.';
};

export function whatFailed(run: DataRun, sample = false): string {
  const { kind, reason } = run;
  const next =
    'Read its output, look at the data, then try again and confirm that it is good, create the data again, or remove this temporary instance.';
  if (kind === 'copy') return whatHappened(run);
  if (kind === 'restore') {
    return `The saved data was not put back. ${reason} Nothing of it runs, and what was saved is still there. Try again, or create the data again.`;
  }
  const changed = sample
    ? 'The sample data may be there only in part.'
    : 'The migration did not succeed. The schema may be partly changed.';
  return `${whatHappened(run)} ${changed} ${whatRuns(run)} ${next}`;
}
