import { FluiStorageClass } from '../../infrastructure/clusters/constants/storage-conventions';
import { parseStorageQuantityToBytes } from '../../../common/utils/storage-quantity.util';
import type { InstanceCeiling } from '../core/instance-limits.core';
import { RealDataState, sizeLabel } from './real/real-data.core';
import { DISK } from './real/engines/engine-copy';
import type { StepFiles } from './step-scripts.core';

/** On the volumes a save made, by which one it was. An application's own never have it. */
export const SAVED_LABEL = 'flui.cloud/saved-data';

export const FROM = '/from';
export const TO = '/to';

/** One volume of an instance, and the one that keeps what was on it. */
export interface SavedVolume {
  /** The application of the instance it is of. */
  app: string;
  claim: string;
  /** Never named as the volumes of an application are, or it would be thrown away as one of them. */
  kept: string;
  size: string;
  storageClass?: string;
  accessModes: string[];
  labels: Record<string, string>;
  /** The server it is on, when it can be on no other. */
  server?: string;
  /** What was on it when it was kept, once that was read again from the volume that keeps it. */
  files?: number;
  bytes?: number;
  sum?: string;
  /** What a copy of it takes. */
  takes?: number;
  /** Some of its files had attributes this does not have. */
  losesAttributes?: true;
}

/** A save on its way, or what is still there of one nothing needs any more. */
export interface SavingData {
  generation: number;
  volumes: SavedVolume[];
  /** There is room for all of it, and the volumes to keep it on are made. */
  hasRoom?: true;
  /** Why it did not come about: what there is of it goes, and then it ends. */
  failed?: string;
  /** It may hold data of the original. */
  real?: RealDataState;
}

const MI = 1024 * 1024;
const FOLDERS = new Set<string>([
  ...Object.values(FluiStorageClass),
  'local-path',
]);

/** A folder on a disk that everything there shares: its size stops nothing, and that disk is what may fill up. */
export const isFolder = ({
  storageClass,
}: Pick<SavedVolume, 'storageClass'>): boolean =>
  !storageClass || FOLDERS.has(storageClass);

/** As big as what it keeps where a size only counts, and as the volume it copies where it is a disk of its own. */
export const keptSize = (volume: SavedVolume): string =>
  isFolder(volume) ? `${Math.ceil(volume.takes / MI)}Mi` : volume.size;

const MARK = 'FLUI_VOLUME';

/** A file this much larger than what is written in it is copied without its holes. */
const HOLES = '$1 * 1024 < $2';

const ALL = 'find . -path ./lost+found -prune -o';
/** What each file is worth on a disk is told apart in one go, or it would take a program for each. */
const LARGE = `${ALL} -type f -links 1 -size +1024k -exec stat -c '%b %s %n' {} +`;

/**
 * Sockets are of a program that ran, and `lost+found` of the disk. `sum` is one
 * for all there is: what each file has in it, whose it is, who may use it, when
 * it was written and what else it is called.
 */
const MEASURE = [
  `count() { (cd "$1"; ${ALL} ! -type s -exec printf 'x%.0s' {} + | wc -c | tr -d ' '); }`,
  `size() { (cd "$1"; ${ALL} -type f -exec stat -c %s {} + | awk '{ s += $1 } END { printf "%.0f", s }'); }`,
  `large() { (cd "$1"; ${LARGE} | awk '/^[0-9]+ [0-9]+ [.]/ && ${HOLES}'); }`,
  `holes() { large "$1" | awk '{ s += $2 } END { printf "%.0f", s }'; }`,
  // How many pieces of 1 MiB of them can have something in them.
  `pieces() { large "$1" | awk '{ m = int(($2 + 1048575) / 1048576); p = int($1 / 8); s += (p < m) ? p : m } END { printf "%.0f", s }'; }`,
  `fills() { echo "$(size "$1") $(large "$1" | awk '{ s += $2 - $1 * 512 - 131072 } END { printf "%.0f", s }')" | awk '{ printf "%.0f", $1 - $2 }'; }`,
  `blocks() { du -sk "$1" | awk 'END { printf "%.0f", $1 * 1024 }'; }`,
  `attributes() { (cd "$1"; ${ALL} ! -type l ! -type s -exec getfattr -d {} + | awk '/=/ && !/^#/ && !/^security.selinux=/ { n++ } END { printf "%d", n }'); }`,
  `sum() { (cd "$1"; { ${ALL} ! -type s ! -type f -exec stat -c '%f %u %g %N' {} + && ${ALL} -type f -exec stat -c '%f %u %g %h %s %Y %N' {} + && ${ALL} -type f -exec sha256sum {} +; } | sort | sha256sum | cut -c1-64); }`,
  DISK,
  `free() { if [ "$FLUI_FOLDER" = yes ]; then disk "$1"; else df -Pk "$1" | awk 'NR == 2 { printf "%.0f", $4 * 1024 }'; fi; }`,
];

/** What its tools complain of can have the name of a file, so it stays where they ran. */
const QUIET = [
  'set -eu',
  'set -o pipefail',
  'exec 2> /tmp/said',
  `no() { echo "${MARK} no=$1"; exit 3; }`,
  `ended() { if [ "$1" = 0 ] || [ "$1" = 3 ]; then return; fi; if grep -qiE 'no space left|quota exceeded' /tmp/said; then echo "${MARK} no=room"; else echo "${MARK} no=failed"; fi; }`,
  "trap 'ended $?' EXIT",
];

/** Reads and writes nothing: what is on a volume while its application goes on, and the room beside it. */
export const lookFiles = (): StepFiles => ({
  main: [
    ...QUIET,
    ...MEASURE,
    `THERE=0; if [ -d ${TO} ]; then THERE=$(blocks ${TO} || true); fi`,
    // A file that goes while it is counted is no failure, and one that keeps what was saved never does.
    `SUM=-; if [ "\${FLUI_WHOLE:-}" = yes ]; then SUM=$(sum ${FROM}); fi`,
    'set +e +o pipefail',
    `echo "${MARK} files=$(count ${FROM}) bytes=$(size ${FROM}) blocks=$(blocks ${FROM}) fills=$(fills ${FROM}) holes=$(holes ${FROM}) pieces=$(pieces ${FROM}) attributes=$(attributes ${FROM}) free=$(free ${FROM}) there=$THERE sum=$SUM"`,
  ].join('\n'),
});

/** Each on a line of its own in the output, so that nothing of what is on the volume has to be shown. */
const WHY: Record<string, string> = {
  open: 'Its database was stopped before it had closed its data, so what is on its volume is no clean copy. It repairs that by itself when it starts. Try again once it runs.',
  room: 'There is no room for it on the disk of its server. Free some there, then try again.',
  other:
    'What was copied is not the same as what was there. Something else may be writing to that volume. Try again.',
  changed:
    'What was saved is not as it was when it was saved, so it was not put back.',
};

/** PostgreSQL takes its file away, and MongoDB empties its own, only once their data is closed. */
const CLOSED = `closed() { if [ -n "$(find ${FROM} -maxdepth 4 -name postmaster.pid | head -n 1)$(find ${FROM} -maxdepth 4 -name mongod.lock -size +0 | head -n 1)" ]; then no open; fi; }`;

/** One file with holes, by pieces: those with nothing but zeros are left out, as they were. */
const DIG = [
  'dig() {',
  'S=$(stat -c %s "$1"); N=$(((S + 1048575) / 1048576)); I=0',
  'truncate -s "$S" "$2"',
  'while [ $I -lt $N ]; do',
  'dd if="$1" of=/tmp/part bs=1048576 skip=$I count=1 status=none',
  'if ! cmp -s /tmp/part /tmp/zero; then',
  'P=$(stat -c %s /tmp/part); J=0',
  'while [ $((J * 65536)) -lt $P ]; do',
  'if ! cmp -s -n 65536 /tmp/part /tmp/zero $((J * 65536)) $((J * 65536)); then',
  'dd if=/tmp/part of="$2" bs=65536 skip=$J seek=$((I * 16 + J)) count=1 conv=notrunc status=none',
  'fi; J=$((J + 1)); done; fi; I=$((I + 1)); done',
  'chown "$(stat -c %u:%g "$1")" "$2"; chmod "$(stat -c %a "$1")" "$2"; touch -r "$1" "$2"',
  '}',
  'dd if=/dev/zero of=/tmp/zero bs=1048576 count=1 status=none',
];

/**
 * Everything on one volume, to another that has nothing else on it. A second
 * time is as good as the first. `summed` is the side that is read once more
 * after it, and says what the copy has to be.
 */
const copyScript = ({
  before = [],
  after = [],
  summed,
}: {
  before?: string[];
  after?: string[];
  summed: string;
}): string =>
  [
    ...QUIET,
    ...MEASURE,
    ...DIG,
    ...before,
    `BEFORE="files=$(count ${FROM}) bytes=$(size ${FROM})"`,
    'if [ -n "${FLUI_EXPECTED:-}" ] && [ "$BEFORE" != "$FLUI_EXPECTED" ]; then no changed; fi',
    `find ${TO} -mindepth 1 -maxdepth 1 ! -name lost+found -exec rm -rf {} +`,
    `if [ "$(free ${TO})" -lt "$(fills ${FROM})" ]; then no room; fi`,
    `large ${FROM} | awk '{ sub(/^[0-9]+ [0-9]+ /, ""); print }' > /tmp/large`,
    `cd ${FROM}`,
    // Read as patterns, so what one of them would mean is taken from it.
    String.raw`{ echo ./lost+found; { find . -type s; cat /tmp/large; } | sed 's/[][*?\\]/\\&/g'; } > /tmp/skipped`,
    `tar -X /tmp/skipped -cf - . | tar -C ${TO} -xpf -`,
    // `tar` gives a link to whoever runs it.
    `for O in $(find . -type l -exec stat -c %u:%g {} + | sort -u); do find . -type l -user "\${O%:*}" -group "\${O#*:}" -print0 | (cd ${TO}; xargs -0 -r chown -h "$O"); done`,
    // An archive has no date before 1970, and gives such a file another.
    'touch -d @0 /tmp/first',
    `find . -type f ! -newer /tmp/first -print0 | xargs -0 -r sh -c 'for F; do touch -r "$F" "$0/$F"; done' ${TO}`,
    `while IFS= read -r F; do if [ -f "$F" ]; then dig "$F" "${TO}/$F"; fi; done < /tmp/large`,
    'sync',
    `if [ "files=$(count ${TO}) bytes=$(size ${TO})" != "$BEFORE" ]; then no other; fi`,
    `SUM=$(sum ${summed})`,
    ...after,
    `echo "${MARK} $BEFORE sum=$SUM"`,
  ].join('\n');

export const saveFiles = (): StepFiles => ({
  main: copyScript({
    before: [CLOSED, 'closed'],
    // What it was closed with is what was copied, and not what somebody opened meanwhile.
    after: ['closed'],
    summed: FROM,
  }),
});

export const restoreFiles = (): StepFiles => ({
  main: copyScript({
    after: ['if [ "$SUM" != "$FLUI_SUM" ]; then no other; fi'],
    summed: TO,
  }),
});

/** As the script of what puts it back writes it. */
export const expected = ({ files, bytes }: SavedVolume): string =>
  `files=${files} bytes=${bytes}`;

/** What a job on a whole volume said of it. Only one that looked says more than how much there is. */
export interface VolumeFacts {
  files: number;
  bytes: number;
  sum?: string;
  blocks?: number;
  fills?: number;
  holes?: number;
  /** Of 1 MiB each, among those of its large files, that are not certain to be empty. */
  pieces?: number;
  attributes?: number;
  /** Below zero once less is left on its disk than what stays free there. */
  free?: number;
  there?: number;
}

const lineIn = (log: string): Record<string, string> | null => {
  const line = log
    .split('\n')
    .reverse()
    .find((l) => l.startsWith(`${MARK} `));
  if (!line) return null;
  return Object.fromEntries(
    line
      .split(' ')
      .slice(1)
      .map((part) => part.split('=') as [string, string]),
  );
};

const LOOKED = [
  'blocks',
  'fills',
  'holes',
  'pieces',
  'attributes',
  'free',
  'there',
];

/** From its output as it was, never with what is hidden in it. Null when it did not say all of it. */
export function factsOfVolume(
  kind: 'look' | 'save' | 'restore',
  log: string,
): VolumeFacts | null {
  const { sum, ...said } = lineIn(log) ?? {};
  const wanted = ['files', 'bytes', ...(kind === 'look' ? LOOKED : [])];
  const isWhole = wanted.every((key) =>
    (key === 'free' ? /^-?\d+$/ : /^\d+$/).test(said[key] ?? ''),
  );
  const hasSum = /^[0-9a-f]{64}$/.test(sum ?? '');
  if (!isWhole || !(hasSum || (kind === 'look' && sum === '-'))) return null;
  return {
    ...(Object.fromEntries(
      wanted.map((key) => [key, Number(said[key])]),
    ) as unknown as VolumeFacts),
    ...(hasSum ? { sum } : {}),
  };
}

/** To the last byte of every file, and whose it is. */
export const isSame = (
  a: Partial<VolumeFacts>,
  b: Pick<SavedVolume, 'files' | 'bytes' | 'sum'>,
): boolean =>
  !!a.sum && a.sum === b.sum && a.files === b.files && a.bytes === b.bytes;

export const STARTED_MEANWHILE =
  'Something started a part of it again, or opened one of its volumes, each time its data was copied. Find what it is, then try again.';

/** Why a job on a whole volume failed, never with the name of a file of it. */
export const whyNotCopiedWhole = (log: string, ended: string): string =>
  WHY[lineIn(log)?.no] ?? ended;

export const toldOfVolume = ({ files, bytes }: VolumeFacts): string =>
  `${files.toLocaleString('en-US')} ${files === 1 ? 'file' : 'files'}, ${sizeLabel(bytes)}.`;

/** A little more than was counted: it goes on growing until it is stopped. */
export const takenBy = ({ fills, blocks }: VolumeFacts): number =>
  Math.ceil(Math.max(fills, blocks) * 1.05) + 16 * MI;

/**
 * How long it takes on a server that is slower than most, in seconds: what a
 * processor of its own needs for each, and what the disk needs whatever it has.
 */
const SPEED = {
  readMi: 1 / 150,
  copiedMi: 1 / 60,
  file: { read: 0.00012, copied: 0.00013 },
  holesMi: 0.015,
  piece: 0.07,
  /** For its job to start, and once for all of it to stop and start again. */
  job: 20,
  around: 60,
};
/** The most a save may keep an instance stopped. A job of it has as long. */
const MOST_STOPPED_MINUTES = 60;

/**
 * About how many minutes everything is stopped while these volumes are copied,
 * and each side of each is read again after it.
 */
export function minutesStopped(
  volumes: VolumeFacts[],
  what: 'save' | 'restore',
  cpuMillicores: number,
): number {
  // What is put back was read before anything stopped.
  const reads = what === 'save' ? 2 : 1;
  const seconds = volumes.map((v) => {
    const { bytes, files, fills = 0, holes = 0, pieces = 0 } = v;
    const work =
      reads * ((bytes / MI) * SPEED.readMi + files * SPEED.file.read) +
      files * SPEED.file.copied +
      (holes / MI) * SPEED.holesMi +
      pieces * SPEED.piece;
    return (
      (work * 1000) / cpuMillicores +
      (fills / MI) * SPEED.copiedMi +
      reads * SPEED.job
    );
  });
  const all = seconds.reduce((sum, s) => sum + s, SPEED.around);
  return Math.ceil(all / 60);
}

export const inMinutes = (minutes: number): string =>
  `${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`;

export const whyTooLong = (minutes: number): string | null =>
  minutes > MOST_STOPPED_MINUTES
    ? `All of it would be stopped for about ${inMinutes(minutes)} while its data is copied and read again, and ${MOST_STOPPED_MINUTES} is the most that may take. Update without saving the data, or remove what it does not need first.`
    : null;

interface Looked {
  volume: SavedVolume;
  /** What it takes, less what goes to make room for it. */
  needs: number;
  free: number;
}

/** The first disk that cannot take all that comes to it, in words. */
export function whyNoDisk(looked: Looked[]): string | null {
  const disks = new Map<string, Looked[]>();
  for (const one of looked.filter(({ volume }) => isFolder(volume))) {
    const { server = '', storageClass = '' } = one.volume;
    const key =
      storageClass === FluiStorageClass.SHARED ? storageClass : server;
    disks.set(key, [...(disks.get(key) ?? []), one]);
  }
  for (const [name, all] of disks) {
    const needs = all.reduce((sum, { needs: n }) => sum + n, 0);
    const free = Math.min(...all.map((l) => l.free));
    if (needs <= free) continue;
    const server = name ? `the server "${name}"` : 'its server';
    const where =
      name === FluiStorageClass.SHARED
        ? 'the storage its servers share'
        : server;
    if (free <= 0) {
      return `There is less than a tenth left of the disk of ${where}, and that much stays free. Free at least ${sizeLabel(needs - free)} there, then ask again.`;
    }
    return `It takes ${sizeLabel(needs)}, and ${sizeLabel(free)} can be used on the disk of ${where}. Free some there, then ask again.`;
  }
  return null;
}

interface Claim {
  spec?: { resources?: { requests?: { storage?: string } } };
}

/** The same for what the instance itself may use. `used` is what is on its volumes now, those that keep a save included. */
export function whyNotWithin(
  ceiling: InstanceCeiling | null | undefined,
  there: Claim[],
  used: number,
  volumes: SavedVolume[],
): string | null {
  if (!ceiling) return null;
  const most = ceiling.storageMi * MI;
  const ofClaim = (c: Claim) =>
    parseStorageQuantityToBytes(c.spec?.resources?.requests?.storage) || 0;
  const declared = there.reduce((sum, c) => sum + ofClaim(c), 0);
  const asks = volumes.reduce(
    (sum, v) => sum + parseStorageQuantityToBytes(keptSize(v)),
    0,
  );
  const takes = volumes.reduce((sum, v) => sum + v.takes, 0);
  const left = Math.min(
    most - declared,
    ceiling.diskMustHold ? most - used : Infinity,
  );
  const needs = ceiling.diskMustHold ? Math.max(asks, takes) : asks;
  if (needs <= left) return null;
  return `It takes ${sizeLabel(needs)}, and ${sizeLabel(Math.max(left, 0))} is left of the ${sizeLabel(most)} its volumes may ask for. What was saved before counts too. Update without saving the data, or make one with a higher limit.`;
}

/** What was saved comes back beside what keeps it, so both have to fit where that is held to. */
export function whyNotBackWithin(
  ceiling: InstanceCeiling | null | undefined,
  volumes: SavedVolume[],
): string | null {
  if (!ceiling?.diskMustHold) return null;
  const most = ceiling.storageMi * MI;
  const needs = volumes.reduce((sum, v) => sum + 2 * v.takes, 0);
  if (needs <= most) return null;
  return `With what was saved, which stays, it takes ${sizeLabel(needs)}, and its volumes may hold ${sizeLabel(most)}. What is there now was left as it is.`;
}
