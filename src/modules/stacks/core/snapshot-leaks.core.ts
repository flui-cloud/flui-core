import { type StackSnapshot } from './snapshot-shape.core';
import { CopyTree, KnownSecret, compileTree, isStrong } from './copy-text.core';

export const MOVE_IT =
  'It has a password or key written in it, which a copy must not take. Put it in a variable marked as secret.';

/** The last look: a secret Flui knows, still readable anywhere, is a component less and not a secret more. */
export function withoutLeaks(
  snapshot: StackSnapshot,
  secrets: KnownSecret[],
): StackSnapshot {
  const values = secrets.map((s) => s.value).filter(isStrong);
  const holds = (part: unknown) => {
    const written = JSON.stringify(part);
    return values.some((v) => written.includes(JSON.stringify(v).slice(1, -1)));
  };
  const leaking = snapshot.components.filter(holds);
  const installs = snapshot.installs.map((i) =>
    holds(i.definition.manifest)
      ? {
          ...i,
          definition: {
            ...i.definition,
            manifest: withoutValues(i.definition.manifest, values),
          },
        }
      : i,
  );
  return {
    ...snapshot,
    installs,
    components: snapshot.components.filter((c) => !leaking.includes(c)),
    refused: [
      ...snapshot.refused,
      ...leaking.map((c) => ({
        component: c.label,
        field: null,
        reason: MOVE_IT,
      })),
    ],
  };
}

function withoutValues(tree: CopyTree, values: string[]): CopyTree {
  return compileTree(tree, (text) =>
    values.some((v) => text.includes(v)) ? '' : text,
  );
}
