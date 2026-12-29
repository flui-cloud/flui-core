/* eslint-disable sonarjs/publicly-writable-directories --
   The paths are inside a container, or of the test alone. */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  SavedVolume,
  factsOfVolume,
  isSame,
  minutesStopped,
  keptSize,
  restoreFiles,
  saveFiles,
  takenBy,
  toldOfVolume,
  whyNoDisk,
  whyNotBackWithin,
  whyNotCopiedWhole,
  whyNotWithin,
  whyTooLong,
} from './volume-copies.core';

const GI = 1024 ** 3;
const volume = (more: Partial<SavedVolume> = {}): SavedVolume => ({
  app: 'a1',
  claim: 'db-data',
  kept: 'flui-saved-3-v1',
  size: '10Gi',
  storageClass: 'local-path',
  accessModes: ['ReadWriteOnce'],
  labels: {},
  server: 'worker-1',
  takes: GI,
  ...more,
});
const claim = (storage: string) => ({
  spec: { resources: { requests: { storage } } },
});
const ceiling = (more = {}) =>
  ({ cpuMillicores: 1, memoryMi: 1, storageMi: 20 * 1024, ...more }) as never;

const linesOf = ({ main }: ReturnType<typeof saveFiles>): string[] =>
  String(main).split('\n');

describe('what a look at a volume says', () => {
  const LINE =
    'FLUI_VOLUME files=3 bytes=10 blocks=4096 fills=8 holes=2 pieces=1 attributes=1 free=99 there=0';
  const SUM = 'a'.repeat(64);
  const facts = {
    files: 3,
    bytes: 10,
    blocks: 4096,
    fills: 8,
    holes: 2,
    pieces: 1,
    attributes: 1,
    free: 99,
    there: 0,
  };

  it('is read from its own line, whatever comes around it', () => {
    expect(factsOfVolume('look', `mounted\n${LINE} sum=-\n`)).toEqual(facts);
    expect(factsOfVolume('look', `${LINE} sum=${SUM}\nx`)).toEqual({
      ...facts,
      sum: SUM,
    });
    expect(
      factsOfVolume('save', `FLUI_VOLUME files=3 bytes=10 sum=${SUM}`),
    ).toEqual({ files: 3, bytes: 10, sum: SUM });
  });

  it.each([
    ['look', ''],
    ['look', 'files=3'],
    ['look', `${LINE.replace('bytes=10', 'bytes=')} sum=-`],
    ['look', `${LINE.replace('bytes=10', 'bytes=***0')} sum=-`],
    ['look', LINE],
    ['save', 'FLUI_VOLUME files=3 bytes=10 sum=-'],
    ['save', 'FLUI_VOLUME files=3 bytes=10'],
    ['restore', `FLUI_VOLUME files=3 bytes=10 sum=${SUM.slice(1)}`],
  ] as const)('is nothing at all when a part is missing: %s %j', (kind, log) =>
    expect(factsOfVolume(kind, log)).toBeNull(),
  );

  it('has less than no room once its disk is past what stays free', () => {
    const full = `${LINE.replace('free=99', 'free=-520093696')} sum=-`;
    expect(factsOfVolume('look', full)).toEqual({ ...facts, free: -520093696 });
    const odd = `${LINE.replace('blocks=4096', 'blocks=-1')} sum=-`;
    expect(factsOfVolume('look', odd)).toBeNull();
  });

  it('is the same only with the same in every file', () => {
    const one = { files: 3, bytes: 10, sum: SUM };
    expect(isSame(one, { ...one })).toBe(true);
    expect(isSame(one, { ...one, sum: 'b'.repeat(64) })).toBe(false);
    expect(isSame({ files: 3, bytes: 10 }, { files: 3, bytes: 10 })).toBe(
      false,
    );
  });

  it('is told in a sentence, with no name of a file', () => {
    expect(toldOfVolume({ files: 1, bytes: 3 * 1024 ** 2 })).toBe(
      '1 file, 3 MB.',
    );
  });

  it('says how long copying it and reading it again takes', () => {
    const of = (more: object, cpu = 1000) =>
      minutesStopped([{ ...facts, ...more }], 'save', cpu);
    expect(of({})).toBe(2);
    const large = { bytes: 10 * GI, fills: 10 * GI };
    expect(of(large)).toBeGreaterThan(4);
    expect(of(large, 250)).toBeGreaterThan(of(large));
    expect(
      minutesStopped([{ ...facts, ...large }], 'restore', 1000),
    ).toBeLessThan(of(large));
    // As measured: 16 MB a second for a large file written here and there.
    expect(of({ holes: GI, pieces: 1024 })).toBeGreaterThanOrEqual(2);
    expect(of({ holes: 100 * GI, pieces: 100 * 1024 })).toBeGreaterThan(90);
    expect(whyTooLong(60)).toBeNull();
    expect(whyTooLong(61)).toMatch(/about 61 minutes.*60 is the most/);
  });

  it('is taken a little larger, because it goes on growing until it stops', () => {
    const large = { ...facts, fills: 10 * GI, blocks: GI };
    expect(takenBy(large)).toBeGreaterThan(10 * GI);
    expect(takenBy({ ...large, fills: 1, blocks: 2 * GI })).toBeGreaterThan(
      2 * GI,
    );
    // How long a file says it is takes nothing by itself.
    expect(takenBy({ ...large, bytes: 900 * GI })).toBeLessThan(11 * GI);
  });
});

describe('the size of a volume that keeps another', () => {
  it('is what it takes where a size only counts, and the same where it is a disk', () => {
    expect(keptSize(volume())).toBe('1024Mi');
    expect(keptSize(volume({ storageClass: 'hcloud-volumes' }))).toBe('10Gi');
  });
});

describe('the room on a disk', () => {
  const one = (more: Partial<SavedVolume>, needs: number, free: number) => ({
    volume: volume(more),
    needs,
    free,
  });

  it('is asked of each server for all that comes to it', () => {
    const both = [one({}, 3 * GI, 5 * GI), one({}, 3 * GI, 5 * GI)];
    expect(whyNoDisk(both.slice(0, 1))).toBeNull();
    expect(whyNoDisk(both)).toMatch(/6.* GB.*5.* GB.*server "worker-1"/);
    both[1].volume.server = 'worker-2';
    expect(whyNoDisk(both)).toBeNull();
  });

  it('says what to free on a disk with less left than what stays free', () => {
    expect(whyNoDisk([one({}, GI, -GI)])).toMatch(
      /less than a tenth.*server "worker-1".*Free at least 2\.0 GB/,
    );
  });

  it('is asked of what comes back too, though what goes for it is as much', () => {
    expect(whyNoDisk([one({}, 0, 0)])).toBeNull();
    expect(whyNoDisk([one({}, 0, -GI)])).toMatch(/Free at least 1\.0 GB/);
    expect(whyNoDisk([one({}, -2 * GI, -GI)])).toBeNull();
  });

  it('is not asked of a disk of its own, which is made as large', () => {
    expect(
      whyNoDisk([one({ storageClass: 'hcloud-volumes' }, 9 * GI, 1)]),
    ).toBeNull();
  });
});

describe('the room within what an instance may ask for', () => {
  it('counts what is declared already, an earlier save included', () => {
    const asks = [volume({ takes: 6 * GI })];
    expect(whyNotWithin(ceiling(), [claim('10Gi')], 0, asks)).toBeNull();
    expect(
      whyNotWithin(ceiling(), [claim('10Gi'), claim('6Gi')], 0, asks),
    ).toMatch(/It takes 6.*4.* is left of the 20/);
    expect(whyNotWithin(null, [claim('900Gi')], 0, asks)).toBeNull();
  });

  it('counts what is really there too, where that has to stay within it', () => {
    const asks = [volume({ takes: 6 * GI })];
    const hard = ceiling({ diskMustHold: true });
    expect(whyNotWithin(hard, [claim('1Gi')], 15 * GI, asks)).not.toBeNull();
    expect(whyNotWithin(ceiling(), [claim('1Gi')], 15 * GI, asks)).toBeNull();
  });
});

describe('the room for what was saved to come back', () => {
  it('is for it and what keeps it, only where that has to stay within it', () => {
    const saved = [volume({ takes: 6 * GI }), volume({ takes: 5 * GI })];
    const hard = ceiling({ diskMustHold: true });
    expect(whyNotBackWithin(hard, saved)).toMatch(/22.*may hold 20/);
    expect(whyNotBackWithin(hard, saved.slice(0, 1))).toBeNull();
    expect(whyNotBackWithin(ceiling(), saved)).toBeNull();
    expect(whyNotBackWithin(null, saved)).toBeNull();
  });
});

describe('why a volume was not copied', () => {
  it.each([
    ['no=open', /stopped before it had closed its data/],
    ['no=room', /no room for it on the disk/],
    ['no=other', /Something else may be writing/],
    ['no=changed', /not as it was when it was saved/],
  ])('is told by %s, without the name of any file', (said, why) => {
    const log = `tar: private/letter.pdf: gone\nFLUI_VOLUME ${said}`;
    expect(whyNotCopiedWhole(log, 'It ended.')).toMatch(why);
    expect(whyNotCopiedWhole(log, 'It ended.')).not.toContain('letter');
  });

  it('is how it ended when nothing says more', () => {
    expect(whyNotCopiedWhole('FLUI_VOLUME no=failed', 'It ended with 1.')).toBe(
      'It ended with 1.',
    );
  });

  it.each([
    ['No space left on device', 'room'],
    ['Disk quota exceeded', 'room'],
    ['Input/output error', 'failed'],
  ])('never has in it what its tools complained of: %s', (complaint, why) => {
    const dir = mkdtempSync(join(tmpdir(), 'said-'));
    const lines = linesOf(saveFiles());
    const start = lines.slice(
      0,
      lines.findIndex((l) => l.startsWith('trap ')) + 1,
    );
    const script = [
      ...start,
      `echo "tar: private/letter.pdf: ${complaint}" >&2`,
      'false | cat',
    ].join('\n');
    const run = () =>
      execFileSync(
        'bash',
        ['-c', script.replaceAll('/tmp/said', join(dir, 'said'))],
        { encoding: 'utf8', stdio: 'pipe' },
      );
    expect(run).toThrow(
      expect.objectContaining({
        status: 1,
        stdout: `FLUI_VOLUME no=${why}\n`,
        stderr: '',
      }),
    );
    rmSync(dir, { recursive: true });
  });
});

describe('what copies a volume', () => {
  it('refuses a database that was not closed only when it saves it', () => {
    expect(saveFiles().main).toMatch(/postmaster\.pid[\s\S]*mongod\.lock/);
    expect(restoreFiles().main).not.toContain('postmaster.pid');
  });

  it('looks once more, when it saves it, whether somebody opened it meanwhile', () => {
    const lines = linesOf(saveFiles());
    expect(lines.filter((l) => l === 'closed')).toHaveLength(2);
    expect(lines.lastIndexOf('closed')).toBeGreaterThan(
      lines.findIndex((l) => l.startsWith('SUM=$(sum /from)')),
    );
  });

  it('gives a file from before 1970 its date back, which an archive does not', () => {
    for (const files of [saveFiles(), restoreFiles()]) {
      expect(linesOf(files).join('\n')).toMatch(
        /touch -d @0 (\S+)\nfind \. -type f ! -newer \1 .*touch -r/,
      );
    }
  });

  it('looks at what it is to put back before it empties anything', () => {
    const { main } = restoreFiles();
    expect(main.indexOf('no changed')).toBeGreaterThan(0);
    expect(main.indexOf('no changed')).toBeLessThan(main.indexOf('rm -rf'));
  });
});
