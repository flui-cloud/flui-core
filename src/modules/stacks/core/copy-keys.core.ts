import type { CopyRemap } from './copy-remap.core';
import type { CopyRefusal } from './stack-snapshot.core';

/** A value of the original a person chose to take along, by the name of its component. */
export interface CarriedKey {
  component: string;
  variable: string;
}

/**
 * Values of the original an answer would take along that are more than an
 * address: a copy without data is made without them. `but` are those that a
 * copy with data was allowed.
 */
export const keysOfOriginal = (
  { components }: Pick<CopyRemap, 'components'>,
  but: CarriedKey[] = [],
): CopyRefusal[] =>
  components.flatMap(({ source, variables }) =>
    variables
      .filter(
        ({ name, answer, original, draws }) =>
          answer?.use === 'source' &&
          (draws || (original && original.why !== 'address')) &&
          !but.some((k) => k.component === source.label && k.variable === name),
      )
      .map(({ name }) => ({
        component: source.label,
        field: `variable ${name}`,
        reason:
          'It is a password or key of the original, which a copy is not given. Give the copy a value of its own, or leave it out.',
      })),
  );
