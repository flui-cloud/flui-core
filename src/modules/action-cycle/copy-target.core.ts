/** Where a copy goes, read by Flui. */
export interface CopyTarget {
  /** The names, or the ids where nothing has them. */
  cluster: string;
  project: string;
  /** On another cluster than the original. Null when the original is gone. */
  isAway: boolean | null;
  /** In another project than the original. Null as above. */
  isOtherProject: boolean | null;
  /** When it is about all that are made from then on. */
  isMany?: boolean;
}

/** Under a key no request can bring along: what stands there was put there by Flui. */
export const GOES_TO = Symbol('goesTo');

export const targetIn = (body: unknown): CopyTarget | undefined =>
  (body as { [GOES_TO]?: CopyTarget } | null | undefined)?.[GOES_TO];

const word = (name: string) => JSON.stringify(name.slice(0, 100));

const whichCluster = ({ isAway }: CopyTarget): string => {
  if (isAway === null) return '';
  return isAway ? ', not the one of the original' : ', that of the original';
};

const place = ({ project, cluster }: CopyTarget): string =>
  `project ${word(project)}, on cluster ${word(cluster)}`;

/** For the question a person answers. Undefined where Flui did not look. */
export function placeClause(body: unknown): string | undefined {
  const target = targetIn(body);
  return target && `in ${place(target)}${whichCluster(target)}`;
}

/** Undefined where Flui did not look. */
export function whereIt(body: unknown): string | undefined {
  const target = targetIn(body);
  return (
    target && `${target.isMany ? 'They go' : 'It goes'} to ${place(target)}`
  );
}

/** The same beside what happens if they say yes. */
export function placeSentence(body: unknown): string | undefined {
  const where = whereIt(body);
  return where && `${where}${whichCluster(targetIn(body))}.`;
}
