import type { InstanceData } from '../data/instance-data.core';
import type { RealDataState } from '../data/real/real-data.core';
import type { StackInstanceEntity } from '../entities/stack-instance.entity';
import { chosenNetwork } from './instance-settings.core';

type Held =
  | Pick<InstanceData, 'real' | 'runs' | 'saved' | 'saving'>
  | null
  | undefined;

/** Something of the original may be in it now. */
export const isInside = (data: Held): boolean =>
  !!data?.real &&
  data.real.state !== 'cleared' &&
  (data.real.state !== 'copying' || data.runs.some((r) => r.kind === 'copy'));

/** What is there was not prepared and checked yet, or is being taken away: only Flui touches it. */
export const isOnlyForFlui = (data: Held): boolean =>
  ['copying', 'preparing', 'clearing'].includes(data?.real?.state);

/** The same, and some of it may be there already. */
export const mayHoldUnready = (data: Held): boolean =>
  isInside(data) && isOnlyForFlui(data);

/** Every copy of the original's data in it, the saved one included, or the part of it a save left. */
export const realCopiesIn = (data: Held): RealDataState[] =>
  [
    isInside(data) ? data.real : null,
    data?.saved?.real,
    data?.saving?.real,
  ].filter(Boolean);

/** Some of it may be as it is in the original, as far as Flui knows. */
export const holdsPeople = (data: Held): boolean =>
  isOnlyForFlui(data) ||
  realCopiesIn(data).some(
    ({ state, databases, checked }) =>
      state !== 'ready' || databases.some((id) => !checked[id]?.length),
  );

/**
 * The same, or it is still to come, or a key of the original was taken along:
 * other code would find it there. The key stays even when the data is gone.
 */
export const holdsOrAwaitsPeople = (
  asked: { generation: number; carriesKeys?: true } | null | undefined,
  data: (Held & Pick<InstanceData, 'renewed'>) | null | undefined,
): boolean =>
  holdsPeople(data) ||
  !!asked?.carriesKeys ||
  (!!asked && (data?.renewed ?? 0) < asked.generation);

/**
 * Whether it was ever given a key of the original, also without any data. Null
 * for one made before that was on record, unless its space was never closed.
 */
export const carriesKeyOfOriginal = (
  instance: Pick<StackInstanceEntity, 'origin' | 'settings' | 'realData'>,
): boolean | null => {
  const { origin } = instance;
  if (typeof origin?.carriesKeys === 'boolean') return origin.carriesKeys;
  return origin?.keptClosed || chosenNetwork(instance) ? null : false;
};
