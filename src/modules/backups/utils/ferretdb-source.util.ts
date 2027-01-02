import type { ApplicationEntity } from '../../applications/entities/application.entity';
import type { BackupArtifactEntity } from '../entities/backup-artifact.entity';
import type { BackupDestinationEntity } from '../entities/backup-destination.entity';
import { counted } from '../../stacks/data/real/engines/engine-copy';

/** One of the two that can bring back a database: a backup of its own, or a copy of its volume. */
export interface DatabaseSource {
  at: Date | string;
  /** Whether it is known to bring it back, not only that nothing says it does not. */
  isSure: boolean;
  /** With its date, for whoever reads why the other was taken. */
  label: string;
}

export interface FerretDbDump extends DatabaseSource {
  artifact: BackupArtifactEntity;
  destination: BackupDestinationEntity;
  /** Undefined when the backup does not say it, which is not zero. */
  documents?: number;
}

/** One that cannot be read now, and why. */
export interface UnreadDump {
  id: string;
  at: Date | string;
  label: string;
  reason: string;
}

/** What a running database holds. */
export interface Held {
  tables: number;
  bytes?: number;
}

/** What a rebuild took, on the application until the next one: whoever loads has to answer the same. */
export interface FerretDbChoice {
  from: 'dump' | 'volume';
  /** When, or when the first one did of those nobody knows to have ended. */
  at: string;
  artifactId?: string;
  /** The dump the one before took, if nobody knows whether it was loaded: kept with this one. */
  kept?: string;
  /** Those that turned out not to load. Tried again only when nothing better can be read. */
  unusable?: string[];
  note?: string;
  /** What the database held once a load had failed, if it could be read. */
  left?: Held;
  /** It may be of a database without its data: what it kept of before stays, also once it is loaded. */
  isDoubtful?: boolean;
  /** Once the data is there. The phase of a rebuild begins again with the next one, before that chooses. */
  loaded?: boolean;
}

/** Only Flui writes it: whoever changes the metadata of an application cannot take it away. */
export const FERRETDB_CHOICE = 'flui.rebuild.data';

type Metadata = object | null | undefined;

export const choiceOf = (metadata: Metadata): FerretDbChoice | undefined =>
  (metadata as Record<string, FerretDbChoice> | null)?.[FERRETDB_CHOICE];

/** What a rebuild took, if nobody wrote that it is loaded. It may be: a rebuild can stop before it says so. */
export const pendingChoice = (
  metadata: Metadata,
): FerretDbChoice | undefined => {
  const choice = choiceOf(metadata);
  return choice?.loaded ? undefined : choice;
};

/** Nothing else may hold what is in a dump that is still to be loaded. */
export const isAwaited = (metadata: Metadata, id: string): boolean => {
  const pending = pendingChoice(metadata);
  return pending?.artifactId === id || pending?.kept === id;
};

/**
 * Never both: a volume that was filled is a database with collections, and a
 * dump goes only into one without any.
 */
export function newerOf(
  dump?: DatabaseSource,
  copy?: DatabaseSource,
): 'dump' | 'volume' | null {
  if (!copy) return dump ? 'dump' : null;
  if (!dump) return 'volume';
  if (dump.isSure !== copy.isSure) return dump.isSure ? 'dump' : 'volume';
  // Of two that may fail, files are there as soon as they are read.
  if (!dump.isSure) return 'volume';
  return new Date(dump.at) >= new Date(copy.at) ? 'dump' : 'volume';
}

const UNSURE = 'Flui cannot tell whether the earlier rebuild ended';

/** The newest, unless that one is known to be empty and another is not. */
const newestHolding = (dumps: FerretDbDump[]): FerretDbDump | undefined =>
  dumps[0]?.documents === 0
    ? (dumps.find((d) => d.documents > 0) ??
      dumps.find((d) => d.documents === undefined) ??
      dumps[0])
    : dumps[0];

interface Readable {
  /** Those that can be read, newest first. */
  dumps: FerretDbDump[];
  unread?: UnreadDump[];
  /** Those that could not be loaded when they were tried. */
  unusable?: string[];
  /** Those an earlier rebuild took, if nobody knows whether it ended: always named. */
  pending?: (string | undefined)[];
  copy?: DatabaseSource;
  /**
   * When an earlier rebuild chose, if nobody knows whether it ended. What was
   * taken after that may be of a database without its data, or of a healthy one.
   */
  since?: Date;
}

interface Chosen {
  from: 'dump' | 'volume' | null;
  dump?: FerretDbDump;
}

function pick({ dumps, unusable = [], copy, since }: Readable): Chosen {
  const isUsable = (d: FerretDbDump) => !unusable.includes(d.artifact.id);
  const usable = dumps.filter(isUsable);
  const failed = dumps.filter((d) => !isUsable(d));
  const dump = since ? newestHolding(usable) : usable[0];
  let from = newerOf(dump, copy);
  if (since && dump && copy) {
    if (dump.documents === 0) from = 'volume';
    else if (new Date(copy.at) > since && dump.documents > 0) from = 'dump';
  }
  const isEmpty = !from || (from === 'dump' && since && dump.documents === 0);
  const again = isEmpty
    ? (failed.find((d) => d.documents !== 0) ?? (from ? undefined : failed[0]))
    : undefined;
  return again ? { from: 'dump', dump: again } : { from, dump };
}

const MOST_NAMED = 3;

/** The dumps that are not used, and why: those of an earlier rebuild first. */
function passedOver(
  { dumps, unread = [], unusable = [], pending = [], copy, since }: Readable,
  { from, dump }: Chosen,
): string[] {
  const used = { dump, volume: copy }[from];
  const isNewer = (at: Date | string) =>
    !used || new Date(at) > new Date(used.at);
  const isPending = (id: string) => pending.includes(id);
  const newest = dumps.find((d) => !unusable.includes(d.artifact.id));
  const whyNot = ({ artifact, documents, at }: FerretDbDump): string => {
    if (unusable.includes(artifact.id)) {
      return ', because it could not be loaded when it was tried';
    }
    if (since && documents === 0) return ', because it holds no documents';
    return isNewer(at) ? '' : ', because a newer backup is used';
  };
  const named = [
    ...unread
      .filter(({ id, at }) => isPending(id) || isNewer(at))
      .map(({ id, at, label, reason }) => ({
        id,
        at,
        said: `${label} is not used, because ${reason}`,
      })),
    ...dumps
      .filter(
        (d) =>
          d !== used &&
          (d === dump ||
            d === newest ||
            isPending(d.artifact.id) ||
            (unusable.includes(d.artifact.id) && isNewer(d.at))),
      )
      .map((d) => ({
        id: d.artifact.id,
        at: d.at,
        said: `${d.label} is not used${whyNot(d)}`,
      })),
  ].sort(
    (a, b) =>
      Number(isPending(b.id)) - Number(isPending(a.id)) ||
      new Date(b.at).getTime() - new Date(a.at).getTime(),
  );
  const listed = new Set(
    [...unread, ...dumps.map((d) => d.artifact)].map((d) => d.id),
  );
  const said = [
    ...(pending.some((id) => id && !listed.has(id))
      ? [
          'a dump that was chosen before is not used, because it is no longer among the backups that can be used',
        ]
      : []),
    ...named.map((d) => d.said),
  ];
  const more = said.length - MOST_NAMED;
  return more > 0
    ? [
        ...said.slice(0, MOST_NAMED),
        `${counted(more, 'other dump')} ${more === 1 ? 'is' : 'are'} not used`,
      ]
    : said;
}

/** What is to be said of a dump that is used. */
function whatItHolds(
  dump: FerretDbDump,
  { dumps, unusable = [], since }: Readable,
): string[] {
  const again = unusable.includes(dump.artifact.id)
    ? [
        `${dump.label} could not be loaded when it was tried, and is tried again because nothing better can be read`,
      ]
    : [];
  const most = dumps.reduce(
    (a, b) => ((b.documents ?? 0) > (a.documents ?? 0) ? b : a),
    dump,
  );
  if (since && most.documents > dump.documents) {
    return [
      ...again,
      `${dump.label} holds ${counted(dump.documents, 'document')} while ${most.label} holds ${counted(most.documents, 'document')}: ${UNSURE}`,
    ];
  }
  return dump.documents === 0
    ? [...again, `${dump.label} holds no documents`]
    : again;
}

/** The newest that can be read, and what is to be said of the others. */
export function chooseSource(
  given: Readable,
): Chosen & { notes: string[]; passed: string[] } {
  const { copy, since } = given;
  const chosen = pick(given);
  const { from, dump } = chosen;
  const isCopyUnknown = !!since && !!copy && new Date(copy.at) > since;
  const passed = passedOver(given, chosen);
  const notes = [...passed];
  if (from === 'dump') {
    if (copy) {
      const isNewer = new Date(copy.at) > new Date(dump.at);
      notes.push(
        `${copy.label} is not used${isCopyUnknown ? ', because what is in it is not known' : ''}${isCopyUnknown && isNewer ? `: ${UNSURE}` : ''}`,
      );
    }
    notes.push(...whatItHolds(dump, given));
  } else if (from && isCopyUnknown) {
    notes.push(`what is in the copy that is used is not known: ${UNSURE}`);
  }
  return { ...chosen, notes, passed };
}

const AT_REST = new Set(['engine-hook', 'writers-stopped']);

/** Whether nothing wrote to the volume while it was copied. */
export const wasAtRest = (
  summary: Record<string, unknown> | null | undefined,
): boolean =>
  summary?.acknowledgedInconsistent !== true &&
  (AT_REST.has(summary?.quiesce as string) ||
    (summary?.quiesce === 'none' && summary?.writersAtStart === 0));

const DATA = ['/var/lib/postgresql/data', '/var/lib/mysql'];

/** The volume its data is on, among those the application has. */
export function dataVolumeOf(
  app: Pick<ApplicationEntity, 'env' | 'volumes'>,
): NonNullable<ApplicationEntity['volumes']>[number] | undefined {
  const volumes = app.volumes ?? [];
  const named = app.env?.find((e) => e.name === 'PGDATA')?.value;
  const kept = named ? [named] : DATA;
  const holding = volumes
    .filter(({ mountPath }) =>
      kept.some((path) => `${path}/`.startsWith(`${mountPath}/`)),
    )
    .sort((a, b) => b.mountPath.length - a.mountPath.length);
  return holding[0] ?? (volumes.length === 1 ? volumes[0] : undefined);
}
