import {
  DatabaseCopy,
  DatabaseDump,
  chooseDatabaseSource,
  isDataSince,
} from './database-source.util';

const dump = (day: number, contents?: object) =>
  ({
    label: `dump ${day}`,
    at: new Date(Date.UTC(2026, 11, day)),
    isSure: true,
    engine: { engine: 'postgres-dump' },
    artifact: { manifestSummary: contents ? { contents } : {} },
  }) as unknown as DatabaseDump;
const copy = (day: number, isSure = true) =>
  ({
    label: `copy ${day}`,
    at: new Date(Date.UTC(2026, 11, day)),
    isSure,
    artifact: {},
  }) as unknown as DatabaseCopy;
const since = new Date(Date.UTC(2026, 11, 10));

describe('chooseDatabaseSource', () => {
  it('takes the newer of the two when no rebuild is unfinished', () => {
    const newer = chooseDatabaseSource({ dumps: [dump(3)], copies: [copy(2)] });
    expect(newer).toMatchObject({ from: 'dump', left: ['copy 2 is not used'] });
    const older = chooseDatabaseSource({ dumps: [dump(1)], copies: [copy(2)] });
    expect(older.from).toBe('volume');
    expect(older.notes[0]).toMatch(/^dump 1 is not used/);
  });

  it('has nothing to take, and says which copy it leaves', () => {
    const { from, left } = chooseDatabaseSource({
      dumps: [],
      copies: [copy(12)],
      since,
    });
    expect(from).toBeNull();
    expect(left[0]).toMatch(/^copy 12 is not used/);
  });

  it('says when the dump it takes may be of an empty database', () => {
    const only = chooseDatabaseSource({ dumps: [dump(12)], copies: [], since });
    expect(only).toMatchObject({ from: 'dump', isDoubtful: true });
    const sound = chooseDatabaseSource({
      dumps: [
        dump(12, { tables: 3, bytes: 20e6 }),
        dump(5, { tables: 3, bytes: 25e6 }),
      ],
      copies: [],
      since,
    });
    expect(sound).toMatchObject({ isDoubtful: false });
    expect(sound.dump.label).toBe('dump 12');
  });

  it('gives up an old copy for a later dump that holds more than structure', () => {
    const after = (bytes: number, ...before: DatabaseDump[]) =>
      chooseDatabaseSource({
        dumps: [dump(25, { tables: 40, bytes }), ...before],
        copies: [copy(5)],
        since,
      });
    const grown = after(60e6);
    expect(grown).toMatchObject({ from: 'dump', isDoubtful: true });
    expect(grown.dump.label).toBe('dump 25');
    expect(grown.left).toEqual(['copy 5 is not used']);
    expect(after(10.7e6).from).toBe('volume');
    expect(after(20e6, dump(3, { tables: 40, bytes: 90e6 })).from).toBe(
      'volume',
    );
  });

  it('prefers what is from before to an empty dump, sure of it or not', () => {
    const empty = dump(12, { tables: 0 });
    const chosen = chooseDatabaseSource({
      dumps: [empty],
      copies: [copy(5, false)],
      since,
    });
    expect(chosen.from).toBe('volume');
    expect(chosen.notes[0]).toMatch(
      /does not know whether that copy holds the whole/,
    );
  });
});

describe('isDataSince', () => {
  const none = { tables: 0, bytes: 0 };

  it('takes away what an empty database of the engine has already', () => {
    const now = { tables: 5, bytes: 10e6 };
    expect(isDataSince('postgres-dump', none, now)).toBe(false);
    expect(isDataSince('mariadb-dump', none, now)).toBe(true);
  });

  it('knows nothing of what could not be read, or of another engine', () => {
    expect(isDataSince('postgres-dump', none, null)).toBe(false);
    expect(isDataSince('postgres-dump', none, { tables: 5 })).toBe(false);
    expect(isDataSince('other', none, { tables: 5, bytes: 9e9 })).toBe(false);
  });
});
