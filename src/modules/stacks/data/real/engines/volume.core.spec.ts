import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sentWith } from '../../../testing/data-world';
import { CopyRefused } from './engine-copy';
import {
  RECEIVES_VOLUMES,
  UNKNOWN_VOLUME_COPY,
  VOLUME_COPY,
  leadsBack,
  needlesFile,
} from './volume.core';
import { codedWords } from '../../../testing/copy-note-words';

const said = (more: object) =>
  Object.entries({ FILES: 3, BYTES: 2_000_000, ...more })
    .map(([name, value]) => `FLUI_COPY_${name}=${value}`)
    .join('\n');
const without = (log: string, name: string) =>
  log.replace(new RegExp(`^FLUI_COPY_${name}=.*$`, 'm'), '');
const look = (answer: string, asked: string[][] = []) =>
  VOLUME_COPY.look({
    ask: async (command) => {
      asked.push(command);
      return answer;
    },
    env: new Map(),
    port: 0,
    folders: ["/data/it's", '/more'],
  });

describe('what an application keeps on its volumes', () => {
  it('is measured where it is, by its folders', async () => {
    const asked: string[][] = [];
    const facts = await look(said({ MOST: 1_500_000 }), asked);
    expect(asked[0].slice(-2)).toEqual(["/data/it's", '/more']);
    execFileSync('sh', ['-n'], { input: asked[0][2] });
    expect(facts).toMatchObject({ bytes: 2_000_000, takes: 2_100_000 });
    expect(facts.disk.limits).toBeGreaterThan(1_500_000);
  });

  it.each([
    ['too many files', said({ FILES: 600_000, MOST: 1 }), /at most 500,000/],
    ['too much', said({ BYTES: 90e9, MOST: 1 }), /too near the 30/],
    ['no way to tell', 'sh: awk: not found', /no tools to say/],
    ['no tool to count', 'FLUI_COPY_MISSING=find', /no `find` to say/],
  ])('is refused with %s', async (_what, answer, why) => {
    await expect(look(answer)).rejects.toThrow(CopyRefused);
    await expect(look(answer)).rejects.toThrow(why);
  });

  it('is told of without a name', () => {
    const log = sentWith({ SQLITE: 2, DAMAGED: 1, CHANGED: 4, ADDRESSES: 1 });
    expect(VOLUME_COPY.howMuch(log)).toBe(
      '3 files, 2 MB. 2 SQLite databases, each as it was at one moment. 1 SQLite database is damaged in the original, and copied like that. 4 files never stopped changing, and may be half old and half new, or missing. 1 file has the address of a part of the original: from a temporary instance nothing of the original can be reached.',
    );
    expect(leadsBack(said({ ADDRESSES: 0, PASSWORDS: 0 }))).toBe('');
  });

  it.each([
    'DONE',
    'FILES',
    'ADDRESSES',
    'PASSWORDS',
    'DAMAGED',
    'UNSEARCHED',
    'ATTRIBUTES',
  ])('are not told of when %s was not said', (name) => {
    const log = sentWith({});
    expect(VOLUME_COPY.howMuch(log)).toContain('3 files');
    expect(VOLUME_COPY.howMuch(without(log, name))).toBe('');
    expect(
      VOLUME_COPY.howMuch(`${without(log, name)}\nFLUI_COPY_${name}=***`),
    ).toBe('');
  });

  it('lead back as far as anybody knows when a database could not be searched', () => {
    expect(leadsBack(sentWith({ UNSEARCHED: 1 }))).toContain(
      '1 SQLite database could not be searched',
    );
  });

  it('say that more is there than could be counted', async () => {
    const { noted } = await look(said({ MOST: 1, HIDDEN: 2 }));
    expect(codedWords(noted).join(' ')).toContain(
      'cannot read 2 folders of it',
    );
    expect(
      codedWords((await look(said({ MOST: 1 }))).noted).join(' '),
    ).not.toContain('cannot read');
  });

  it('are given the time it takes to search what their databases hold', async () => {
    const big = { FILES: 1, BYTES: 7e9, MOST: 7e9 };
    await expect(look(said(big))).resolves.toBeDefined();
    await expect(look(said({ ...big, SEARCHED: 7e9 }))).rejects.toThrow(
      /with 6.5 GB of SQLite databases to search.*too near the 30/,
    );
  });

  it('are said to take as long again as what most likely changed while they are read', async () => {
    const files = { FILES: 60_000, BYTES: 5_000_000_000, MOST: 1_000_000_000 };
    const quick = await look(said(files));
    expect(quick.again).toBe(108);
    // One that changed is searched whole again, while the original waits.
    const searched = await look(said({ ...files, SEARCHED: 1_000_000_000 }));
    expect(searched.again).toBe(347);
  });

  it.each([
    'room',
    'disk',
    'unreachable',
    'gone',
    'busy',
    'lost',
    'waited',
    'moved',
  ])('has a reason of its own when it is refused for %s', (why) => {
    const reason = VOLUME_COPY.whyNot(`FLUI_COPY_REFUSED=${why}`);
    expect(reason).not.toContain('does not recognise');
    expect(reason.length).toBeGreaterThan(40);
  });
});

describe('the scripts of the two jobs', () => {
  const at = mkdtempSync(join(tmpdir(), 'flui-'));
  afterAll(() => rmSync(at, { recursive: true }));
  /** What the job is made of, without what sets it going. */
  const python = (files: object, then: string): string => {
    const script = String((files as Record<string, string>)['copy.py']);
    const [parts] = script.split('\ntry:\n    copy()');
    const file = join(at, 'part.py');
    writeFileSync(
      file,
      `${parts}\nHERE = STAGE = ${JSON.stringify(at)}\n${then}`,
    );
    return execFileSync('python3', ['-I', file], { cwd: at }).toString().trim();
  };

  it('can be read by Python', () => {
    for (const files of [VOLUME_COPY.files, RECEIVES_VOLUMES]) {
      writeFileSync(join(at, 'whole.py'), files['copy.py'] as string);
      execFileSync('python3', [
        '-c',
        'import ast, sys; ast.parse(open(sys.argv[1]).read())',
        join(at, 'whole.py'),
      ]);
    }
  });

  const DATABASE = `
import tempfile
place = os.fsencode(tempfile.mkdtemp())
STAGE = tempfile.mkdtemp()
name = place + b"/odd %41?#'.db"
db = sqlite3.connect(name, isolation_level=None)
db.execute('PRAGMA journal_mode=WAL')
db.execute('CREATE TABLE t(a)')
db.execute('INSERT INTO t VALUES (1)')
def rows():
    c = sqlite3.connect(STAGE + '/made')
    try:
        return c.execute('SELECT count(*) FROM t').fetchone()[0]
    finally:
        c.close()
later = time.time_ns() + 5 * 10 ** 9
now = time.time_ns
`;

  it('copy a SQLite database in use with what is not in its file yet', () => {
    expect(
      python(
        VOLUME_COPY.files,
        `${DATABASE}
print(bool(online(name, [0])), is_sound(STAGE + '/made'), rows())`,
      ),
    ).toBe('True True 1');
  });

  it('copy one nobody has open as it lies there, and only when nothing of it moves', () => {
    expect(
      python(
        VOLUME_COPY.files,
        `${DATABASE}
db.close()
print(at_rest(name))
time.time_ns = lambda: later
print(bool(at_rest(name)), is_sound(STAGE + '/made'), rows())
copyfile = shutil.copyfile
def moved(a, b):
    copyfile(a, b)
    os.utime(a, ns=(1, 1))
shutil.copyfile = moved
print(at_rest(name), os.listdir(STAGE))`,
      ),
    ).toBe('None\nTrue True 1\nNone []');
  });

  const FILLED = `${DATABASE}
db.execute('PRAGMA journal_mode=DELETE')
db.execute('INSERT INTO t SELECT randomblob(4000) FROM (WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 3000) SELECT i FROM n)')
hasty = sqlite3.connect(name, isolation_level=None, timeout=0)
wrote = []
def turn(_):
    if len(wrote) < most:
        hasty.execute('INSERT INTO t VALUES (2)')
        wrote.append(1)
time.sleep = turn
`;

  it('let whoever writes in a database have a turn while it is read, and take it whole all the same', () => {
    expect(
      python(
        VOLUME_COPY.files,
        `${FILLED}
most = 3
print(bool(online(name, [0])), len(wrote), is_sound(STAGE + '/made'), rows())`,
      ),
    ).toBe('True 3 True 3004');
  });

  it('give up on a database that is written all the time', () => {
    expect(
      python(
        VOLUME_COPY.files,
        `${FILLED}
most = 10 ** 6
try:
    online(name, [0])
except Busy:
    print('busy', len(wrote) < 100)`,
      ),
    ).toBe('busy True');
  });

  it('tell a database that is damaged from one only the application can check', () => {
    expect(
      python(
        VOLUME_COPY.files,
        `${DATABASE}
db.create_collation('own', lambda a, b: (a > b) - (a < b))
db.execute('CREATE TABLE u(a TEXT COLLATE own PRIMARY KEY)')
db.execute("INSERT INTO u VALUES ('one'), ('two')")
online(name, [0])
print(is_sound(STAGE + '/made'), rows())
db.execute('DROP TABLE u')
online(name, [0])
raw = open(STAGE + '/made', 'rb').read()
open(STAGE + '/made', 'wb').write(raw[:4096] + os.urandom(len(raw) - 4096))
print(is_sound(STAGE + '/made'))`,
      ),
    ).toBe('None 1\nFalse');
  });

  const FINDER = (more = '') => {
    writeFileSync(
      join(at, 'needles'),
      needlesFile({
        addresses: ['shop-db-svc'],
        passwords: ['correct-horse', '48151623'],
        settled: [],
      }),
    );
    return `
if not hasattr(sqlite3.Connection, 'setlimit'):
    class Limited(sqlite3.Connection):
        def setlimit(self, *_):
            pass
    sqlite3.SQLITE_LIMIT_LENGTH = 0
    plain = sqlite3.connect
    sqlite3.connect = lambda at, **how: plain(at, factory=Limited, **how)
f = Finder()
f.begin((b'/from/0', b'x.db'))
${more}`;
  };

  it('find a password in a database where its file has it in two pieces', () => {
    expect(
      python(
        VOLUME_COPY.files,
        `${DATABASE}
db.execute('PRAGMA journal_mode=DELETE')
db.execute('PRAGMA secure_delete=ON')
db.execute('INSERT INTO t VALUES (48151623)')
for before in range(4000, 8200, 5):
    db.execute('DELETE FROM t WHERE length(a) > 100')
    db.execute('INSERT INTO t VALUES (?)', ('.' * before + 'correct-horse' + '.' * (18000 - before),))
    raw = open(name, 'rb').read()
    if b'correct-horse' not in raw:
        break
db.close()
${FINDER(`f.see(0, raw)
print(b'correct-horse' in raw, len(f.found['PASSWORDS']))
print(f.values(name), len(f.found['PASSWORDS']), len(f.found['ADDRESSES']))
open(name, 'r+b').truncate(5000)
print(f.values(name))`)}`,
      ),
    ).toBe('False 0\nTrue 1 0\nFalse');
  });

  it('look for what is short in many values at once, and never across two of them', () => {
    expect(
      python(
        VOLUME_COPY.files,
        `${DATABASE}
db.executemany('INSERT INTO t VALUES (?)', [('correct-',), ('horse',), ('x' * 70000 + 'correct-',), ('horse',)])
db.close()
${FINDER(`asked = []
see = f.see
def counted(at, part):
    asked.append(len(part))
    see(at, part)
f.see = counted
print(f.values(name), len(f.found['PASSWORDS']), len(asked))
db = sqlite3.connect(name, isolation_level=None)
db.executemany('INSERT INTO t VALUES (?)', [('%09d' % n,) for n in range(20000)] + [('a correct-horse',)])
db.close()
asked.clear()
print(f.values(name), len(f.found['PASSWORDS']), len(asked) < 10)`)}`,
      ),
    ).toBe('True 0 3\nTrue 1 True');
  });

  it('are asked for by a name beside them that is a pipe, and do not wait for it', () => {
    expect(
      python(
        VOLUME_COPY.files,
        `
import tempfile
place_of = lambda fd: root + b'/x'
root = os.fsencode(tempfile.mkdtemp())
os.mkfifo(root + b'/x')
s = Sender.__new__(Sender)
s.sent, s.databases = {}, set()
print(s.is_beside(root, b'x-wal'))`,
      ),
    ).toBe('False');
  });

  /** What a sender says of files that are really there, without the other side. */
  const SENDER = `
import io, tempfile
class Conn:
    def makefile(self, *_):
        return io.BytesIO()
opened = lambda root, path, flags=0: os.open(os.path.join(root, path), os.O_RDONLY | os.O_NOFOLLOW | flags)
os.listxattr = lambda *_, **__: []
blocks = lambda fd, size: [(0, os.pread(fd, size, 0))]
root = os.fsencode(tempfile.mkdtemp() + '/0')
os.mkdir(root)
s = Sender(Conn())
told = []
s.line = lambda what: 'k' in what and told.append(what['k'] + ' ' + base64.b64decode(what['p']).decode() + (' > ' + base64.b64decode(what['l']).decode() if what['k'] == 'h' else ''))
def write(name, text):
    with open(os.path.join(root, name), 'w') as f:
        f.write(text)
`;
  const withNeedles = (then: string) =>
    python(VOLUME_COPY.files, `${FINDER()}${SENDER}${then}`);

  it('tell again every name a file had, once another file took one of them', () => {
    expect(
      withNeedles(`
write(b'a', 'old')
os.link(root + b'/a', root + b'/b')
os.link(root + b'/a', root + b'/c')
for path in (b'', b'a', b'b', b'c'):
    s.one(root, path)
print(told)
told.clear()
os.remove(root + b'/a')
write(b'a', 'new')
s.one(root, b'a')
print(told)`),
    ).toBe("['d ', 'f a', 'h b > a', 'h c > a']\n['f a', 'f c', 'h b > c']");
  });

  it('read a database by the one of its names it is used by', () => {
    expect(
      withNeedles(`
STAGE = tempfile.mkdtemp()
db = sqlite3.connect(root + b'/w.db', isolation_level=None)
db.execute('PRAGMA journal_mode=WAL')
db.execute('CREATE TABLE t(a)')
db.execute('PRAGMA wal_checkpoint(TRUNCATE)')
db.execute('INSERT INTO t VALUES (1)')
os.link(root + b'/w.db', root + b'/a.db')
st = os.stat(root + b'/a.db')
key = (root, b'a.db')
def used():
    s.several.clear()
    return s.used_as(key, st)[1].decode(), len(s.several)
print(*used())
s.alike = {(st.st_dev, st.st_ino): [key, (root, b'w.db')]}
print(*used())
made = s.snapshot(key, s.used_as(key, st), st.st_size, (st.st_dev, st.st_ino))
print(sqlite3.connect(made).execute('SELECT count(*) FROM t').fetchone()[0])`),
    ).toBe('a.db 1\nw.db 0\n1');
  });

  it.each(['a.db', 'w.db'])(
    'read a database without what an older name of it still has beside it, from %s',
    (from) => {
      expect(
        withNeedles(`
STAGE = tempfile.mkdtemp()
db = sqlite3.connect(root + b'/w.db', isolation_level=None)
db.execute('PRAGMA journal_mode=WAL')
db.execute('CREATE TABLE t(a)')
db.executemany('INSERT INTO t VALUES (?)', [(n,) for n in range(50)])
os.link(root + b'/w.db', root + b'/a.db')
shutil.copyfile(root + b'/w.db-wal', root + b'/a.db-wal')
db.close()
time.sleep(0.05)
def write(n):
    db = sqlite3.connect(root + b'/w.db', isolation_level=None)
    db.executemany('INSERT INTO t VALUES (?)', [(n,)] * 3000)
    return db
write(1).close()
st = os.stat(root + b'/w.db')
names = [(root, b'a.db'), (root, b'w.db')]
s.alike = {(st.st_dev, st.st_ino): names}
def rows():
    st = os.stat(root + b'/w.db')
    key = (root, b'${from}')
    used = s.used_as(key, st)
    made = s.snapshot(key, used, st.st_size, (st.st_dev, st.st_ino))
    print(used[1].decode(), sqlite3.connect(made).execute('SELECT count(*) FROM t').fetchone()[0], len(s.several))
rows()
open_ = write(2)
rows()`),
      ).toBe('w.db 3050 1\nw.db 6050 1');
    },
  );

  /** A database whose first page is no longer one, last touched a while ago. */
  const DAMAGED = `
STAGE = tempfile.mkdtemp()
def damaged(name):
    with open(os.path.join(root, name), 'wb') as f:
        f.write(MAGIC + b'x' * 9000)
now = time.time_ns
time.time_ns = lambda: now() + 10 ** 10
def walk(*paths):
    os.chmod(root, 0o555)
    for path in paths:
        if (root, path) not in s.sent:
            s.one(root, path)
    os.chmod(root, 0o755)
`;

  it.each([
    ['nothing', '', "['d ', 'f x.db', 'f z']"],
    [
      'what it still had to write',
      "write(b'x.db-wal', 'some')",
      "['d ', 'f x.db', 'f x.db-wal', 'f z']",
    ],
  ])(
    'send a damaged database as it is, with %s beside it, and go on',
    (_what, beside, sent) => {
      expect(
        withNeedles(`${DAMAGED}
damaged(b'x.db')
${beside}
write(b'z', 'z')
walk(b'', b'x.db', b'x.db-wal', b'z')
print(told)
print(len(s.damaged), len(s.unsure))`),
      ).toBe(`${sent}\n1 0`);
    },
  );

  it('send what is beside a damaged database again when it changed', () => {
    expect(
      withNeedles(`${DAMAGED}
damaged(b'x.db')
write(b'x.db-wal', 'some')
walk(b'', b'x.db')
told.clear()
s.one(root, b'x.db-wal')
print(told)`),
    ).toBe("['f x.db-wal']");
  });

  /** What was sent, with how long it was. */
  const SIZES = `
sizes = {}
def line(what):
    if 's' in what:
        sizes[told[-1]] = what['s']
    elif 'k' in what:
        told.append(base64.b64decode(what['p']).decode())
s.line = line
`;

  it.each(['-journal', '-wal'])(
    'leave nothing in the %s of a database that was none yet when it was sent',
    (end) => {
      expect(
        withNeedles(`${DAMAGED}${SIZES}
write(b'x.db', '\\0' * 100)
write(b'x.db${end}', 'undo correct-horse')
walk(b'', b'x.db', b'x.db${end}')
print(sizes, s.finder.told()['PASSWORDS'])
os.remove(root + b'/x.db')
db = sqlite3.connect(root + b'/x.db')
db.execute('CREATE TABLE t(a)')
db.close()
s.one(root, b'x.db')
s.one(root, b'x.db${end}')
print(sizes['x.db${end}'], sizes['x.db'] > 100, s.finder.told()['PASSWORDS'], len(s.databases))`),
      ).toBe(`{'x.db': 100, 'x.db${end}': 18} 1\n0 True 0 1`);
    },
  );

  it('leave nothing in the log of a damaged database that has none any more', () => {
    expect(
      withNeedles(`${DAMAGED}${SIZES}
damaged(b'x.db')
write(b'x.db-wal', 'some')
walk(b'', b'x.db')
print(sizes['x.db-wal'])
os.remove(root + b'/x.db-wal')
s.sent.pop((root, b'x.db'))
walk(b'x.db')
print(sizes['x.db-wal'], len(s.damaged))`),
    ).toBe('4\n0 1');
  });

  it('do not send the log of a database that went after it was sent', () => {
    expect(
      withNeedles(`
STAGE = tempfile.mkdtemp()
db = sqlite3.connect(root + b'/x.db')
db.execute('CREATE TABLE t(a)')
db.close()
s.one(root, b'')
s.one(root, b'x.db')
os.remove(root + b'/x.db')
write(b'x.db-wal', 'late')
told.clear()
s.one(root, b'x.db-wal')
print(told)`),
    ).toBe('[]');
  });

  it('leave nothing beside a database that is no longer damaged', () => {
    expect(
      withNeedles(`${DAMAGED}
sizes = []
line = s.line
s.line = lambda what: sizes.append(what['s']) if 's' in what else line(what)
damaged(b'x.db')
write(b'x.db-wal', 'some')
walk(b'', b'x.db')
for end in (b'', b'-wal'):
    os.remove(root + b'/x.db' + end)
db = sqlite3.connect(root + b'/x.db')
db.execute('CREATE TABLE t(a)')
db.close()
told.clear()
sizes.clear()
s.one(root, b'x.db')
s.one(root, b'x.db-wal')
print(sorted(told), sizes[0], len(sizes), len(s.damaged), len(s.beside))`),
    ).toBe("['f x.db', 'f x.db-wal'] 0 2 0 0");
  });

  /** A database with two names, and what lies beside them. */
  const TWO_NAMES = `
write(b'a.db', 'x')
os.link(root + b'/a.db', root + b'/w.db')
st = os.stat(root + b'/a.db')
names = [(root, b'a.db'), (root, b'w.db')]
s.alike = {(st.st_dev, st.st_ino): names}
def beside(name, before):
    write(name, 'x')
    at = st.st_mtime - before
    os.utime(root + b'/' + name, (at, at))
def used():
    s.several.clear()
    return {s.used_as(key, st)[1].decode() for key in names}, bool(s.several)
`;

  it('read a database by the name somebody has it open by, whatever lies beside the other', () => {
    expect(
      withNeedles(`${TWO_NAMES}
beside(b'a.db-wal', -5)
beside(b'w.db-wal', 5)
is_held = lambda path: 1 if path.endswith(b'w.db-shm') else None
print(*used())
is_held = lambda path: path
print(used()[1])
is_held = lambda path: 1
print(used()[1])`),
    ).toBe("{'w.db'} False\nTrue\nFalse");
  });

  it('read a database by the name it was last open by, once that was stopped', () => {
    expect(
      withNeedles(`${TWO_NAMES}
beside(b'w.db-wal', 5)
is_held = lambda path: 1 if path.endswith(b'w.db-shm') else None
used()
is_held = lambda path: None
print(*used())
os.remove(root + b'/w.db-wal')
print(*used())
beside(b'a.db-wal', -5)
print(*used())`),
    ).toBe("{'w.db'} False\n{'w.db'} False\n{'a.db'} False");
  });

  it('say that it cannot tell, when another name was written by since the one it was last open by', () => {
    expect(
      withNeedles(`${TWO_NAMES}
beside(b'w.db-wal', 5)
is_held = lambda path: 1 if path.endswith(b'w.db-shm') else None
used()
is_held = lambda path: None
beside(b'a.db-wal', 9)
print(*used())
beside(b'a.db-wal', -5)
print(*used())`),
    ).toBe("{'w.db'} False\n{'w.db'} True");
  });

  it.each([
    ['taken away', "os.remove(root + b'/dir/x.db')", 'False'],
    [
      'called something else',
      "os.rename(root + b'/dir/x.db', root + b'/dir/y.db')",
      'False',
    ],
    [
      'replaced by another',
      "write(b'new', 'another'); os.rename(root + b'/new', root + b'/dir/x.db')",
      'True',
    ],
    [
      'in a folder that is a file now',
      "shutil.rmtree(root + b'/dir'); write(b'dir', 'a file now')",
      'False',
    ],
    [
      'in a folder that leads to itself now',
      "shutil.rmtree(root + b'/dir'); os.symlink('dir', root + b'/dir')",
      'False',
    ],
  ])(
    'go on when a database is %s while it is read',
    (_what, becomes, isThere) => {
      expect(
        withNeedles(`
STAGE = tempfile.mkdtemp()
s.finder.over = True
os.mkdir(root + b'/dir')
write(b'dir/x.db', MAGIC.decode() + 'x' * 9000)
s.one(root, b'')
s.one(root, b'dir')
slept = []
def sleep(_):
    if not slept:
        ${becomes}
    slept.append(1)
time.sleep = sleep
s.one(root, b'dir/x.db')
print(told, len(slept), s.unsure == [(root, b'dir/x.db')], len(s.cut))
told.clear()
s.one(root, b'dir/x.db')
print(bool(told), len(s.unsure), len(s.cut))`),
      ).toBe(
        `['d ', 'd dir'] 1 True 1\n${isThere} 1 ${isThere === 'True' ? 0 : 1}`,
      );
    },
  );

  it('bring its other names again too when a database is gone while it is read', () => {
    expect(
      withNeedles(`
STAGE = tempfile.mkdtemp()
write(b'a.db', 'no database yet, correct-horse')
os.link(root + b'/a.db', root + b'/b.db')
for path in (b'', b'a.db', b'b.db'):
    s.one(root, path)
print(s.finder.told()['PASSWORDS'])
told.clear()
os.remove(root + b'/a.db')
other = sqlite3.connect(root + b'/new', isolation_level=None)
other.execute('CREATE TABLE t(a)')
other.close()
with open(root + b'/new', 'rb') as new, open(root + b'/b.db', 'wb') as f:
    f.write(new.read())
os.link(root + b'/b.db', root + b'/a.db')
def sleep(_):
    if os.path.exists(root + b'/a.db'):
        os.remove(root + b'/a.db')
time.sleep = sleep
now = time.time_ns
def at_rest(path):
    return None
real, online = online, lambda path, restarts: None if path.endswith(b'a.db') else real(path, restarts)
s.one(root, b'a.db')
print(told, len(s.cut), len(s.databases), s.finder.told()['PASSWORDS'])`),
    ).toBe("1\n['gone a.db', 'f b.db'] 1 1 0");
  });

  it.each([
    ['a folder', "os.mkdir(root + b'/a')", 'd a'],
    ['a link', "os.symlink('b', root + b'/a')", 'l a'],
  ])(
    'give the other names of a file what it had once its first name is %s',
    (_what, becomes, sent) => {
      expect(
        withNeedles(`
write(b'a', 'some')
os.link(root + b'/a', root + b'/b')
for path in (b'', b'a', b'b'):
    s.one(root, path)
told.clear()
os.remove(root + b'/a')
${becomes}
s.one(root, b'a')
print(told, [k[1].decode() for k, v in s.sent.items() if isinstance(v, tuple)])`),
      ).toBe(`['${sent}', 'f b'] []`);
    },
  );

  it('go over the folders again for what was called something else meanwhile', () => {
    expect(
      withNeedles(`
os.mkdir(root + b'/photos')
write(b'photos/one', 'some')
write(b'x.db', MAGIC.decode())
write(b'x.db-wal', 'some')
os.mkfifo(root + b'/pipe')
os.utime(root + b'/photos/one', (1, 1))
begun = time.time_ns() - 10 ** 10
going = under(root)
s.one(root, next(going))
s.one(root, b'pipe')
s.one(root, b'x.db-wal')
s.sent[(root, b'x.db')] = 'sent'
os.rename(root + b'/photos', root + b'/pictures')
write(b'new', 'since')
print([path for _, path in s.missed([root])])
print([path for _, path in s.missed([root], begun)])
for key in s.missed([root]):
    s.one(*key)
print(s.missed([root]), told[-3:])`),
    ).toBe(
      "[b'new', b'pictures', b'pictures/one']\n[b'pictures/one']\n[] ['f new', 'd pictures', 'f pictures/one']",
    );
  });

  it('never make an empty database of what one that is gone left beside it', () => {
    expect(
      withNeedles(`
STAGE = tempfile.mkdtemp()
write(b'x.db-wal', 'some')
now = time.time_ns
time.time_ns = lambda: now() + 10 ** 10
print(at_rest(root + b'/x.db'))
write(b'x.db', 'some')
print(bool(at_rest(root + b'/x.db')))`),
    ).toBe('None\nTrue');
  });

  it('take back what was sent of a database that is gone since', () => {
    expect(
      withNeedles(`
STAGE = tempfile.mkdtemp()
write(b'x', 'no database yet')
s.one(root, b'')
s.one(root, b'x')
write(b'x', MAGIC.decode() + 'x' * 9000)
time.sleep = lambda _: os.path.exists(root + b'/x') and os.remove(root + b'/x')
s.one(root, b'x')
print(told, (root, b'x') in s.sent)`),
    ).toBe("['d ', 'f x', 'gone x'] False");
  });

  it('undo a commit that ended half way, and none that ended long before', () => {
    expect(
      withNeedles(`${TWO_NAMES}
beside(b'w.db-journal', 5)
print(*used())
beside(b'w.db-journal', 500)
print(*used())`),
    ).toBe("{'w.db'} True\n{'a.db'} True");
  });

  (process.platform === 'linux' ? it : it.skip)(
    'know a database somebody has open',
    () => {
      expect(
        withNeedles(`
import subprocess, sys
def ask():
    return is_held(root + b'/x.db-shm') is not None
print(ask())
other = subprocess.Popen([sys.executable, '-c', '''
import sqlite3, sys
db = sqlite3.connect(sys.argv[1], isolation_level=None)
db.execute("PRAGMA journal_mode=WAL")
db.execute("CREATE TABLE t(a)")
print("open", flush=True)
sys.stdin.read()
''', os.fsdecode(root + b'/x.db')], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
other.stdout.readline()
print(ask())
other.kill()
other.wait()
print(ask())`),
      ).toBe('False\nTrue\nFalse');
    },
  );

  const begun = (addresses: number, passwords: number, unsearched: number) => [
    `FLUI_COPY_FIRST_ADDRESSES=${addresses}`,
    `FLUI_COPY_FIRST_PASSWORDS=${passwords}`,
    `FLUI_COPY_FIRST_UNSEARCHED=${unsearched}`,
    'FLUI_COPY_FIRST=yes',
  ];

  const TWICE = `
TWICE, SETTLED = True, -1
s.last, s.finder.over = False, True
s.listed([root])
def first():
    for path in sorted(under(root)):
        s.one(root, path)
    s.wait()
    told.clear()
wait = Sender.wait
AGAIN = root
def again():
    try:
        s.again([root])
    except SystemExit:
        pass
    print(told)
`;

  it('send a second time what changed since, whatever became of it, and nothing else', () => {
    expect(
      withNeedles(`${TWICE}
for name in (b'same', b'changed', b'gone', b'one', b'was-file'):
    write(name, 'old')
os.link(root + b'/one', root + b'/two')
os.mkdir(root + b'/dir')
write(b'dir/in', 'old')
s.finder.begin(None)
write(b'correct-horse.txt', 'x')
first()
print(s.finder.told()['PASSWORDS'])
os.remove(root + b'/correct-horse.txt')
write(b'changed', 'new')
write(b'one', 'both')
os.remove(root + b'/gone')
os.remove(root + b'/was-file')
os.mkdir(root + b'/was-file')
shutil.rmtree(root + b'/dir')
write(b'dir', 'a file now')
again()
print(s.finder.told()['PASSWORDS'], len(s.unsure), len(s.cut))`),
    ).toBe(
      [
        ...begun(0, 1, 0),
        '1',
        'FLUI_COPY_TAKEN=yes',
        "['gone was-file', 'gone two', 'gone one', 'gone gone', 'gone dir/in', 'gone dir', 'gone correct-horse.txt', 'gone changed', 'd ', 'd was-file', 'f changed', 'f dir', 'f one', 'h two > one']",
        '0 0 0',
      ].join('\n'),
    );
  });

  it.each([
    [true, 'FLUI_COPY_REFUSED=leads'],
    [false, 'FLUI_COPY_FIRST=yes'],
  ])(
    'end before anything is stopped for files that would lead a permanent copy back: %s',
    (stays, last) => {
      const log = withNeedles(`${TWICE}
STAYS = ${stays ? 'True' : 'False'}
s.finder.begin(None)
write(b'correct-horse.txt', 'x')
try:
    first()
except SystemExit:
    pass`);
      expect(log.split('\n')).toEqual([
        'FLUI_COPY_FIRST_ADDRESSES=0',
        'FLUI_COPY_FIRST_PASSWORDS=1',
        'FLUI_COPY_FIRST_UNSEARCHED=0',
        last,
      ]);
      // What was found on the way is never taken for what the copy holds.
      expect(leadsBack(log)).toBe('');
      const why = [VOLUME_COPY, UNKNOWN_VOLUME_COPY].map((c) => c.whyNot(log));
      const said = expect.stringMatching(
        /^The original was not stopped\. 1 file has a password.*so its files were not kept/,
      );
      expect(why).toEqual(stays ? [said, said] : [null, null]);
    },
  );

  it('read a database again by the name it is used by since', () => {
    expect(
      withNeedles(`${TWICE}
STAGE = tempfile.mkdtemp()
def used(name, value):
    db = sqlite3.connect(os.path.join(root, name), isolation_level=None)
    db.execute('PRAGMA journal_mode=WAL')
    db.execute('PRAGMA wal_autocheckpoint=0')
    db.execute('CREATE TABLE IF NOT EXISTS t(a)')
    db.execute('INSERT INTO t VALUES (%d)' % value)
    return db
def tidy():
    for end in BESIDE:
        if os.path.exists(root + b'/a.db' + end):
            os.remove(root + b'/a.db' + end)
used(b'a.db', 1).close()
tidy()
first()
os.link(root + b'/a.db', root + b'/z.db')
os.remove(root + b'/a.db')
tidy()
os.link(root + b'/z.db', root + b'/m.db')
held = used(b'z.db', 2)
made, snapshot = [], s.snapshot
def counted(*asked):
    file = snapshot(*asked)
    made.append((asked[1][1], sqlite3.connect(file).execute('SELECT count(*) FROM t').fetchone()[0]))
    return file
s.snapshot = counted
again()
print(made)`),
    ).toBe(
      [
        ...begun(0, 0, 0),
        'FLUI_COPY_TAKEN=yes',
        "['gone a.db', 'd ', 'f m.db', 'h z.db > m.db']",
        "[(b'z.db', 2)]",
      ].join('\n'),
    );
  });

  it('take a database that is sound by then, without what went with it while it was damaged', () => {
    expect(
      withNeedles(`${DAMAGED}${TWICE}
online = lambda *_: None
damaged(b'x.db')
write(b'x.db-wal', 'some')
first()
print(len(s.damaged), len(s.beside), s.finder.told())
os.remove(root + b'/x.db')
os.remove(root + b'/x.db-wal')
db = sqlite3.connect(root + b'/x.db')
db.execute('CREATE TABLE t(a)')
db.close()
write(b'x.db-wal', '')
again()
print(len(s.databases), len(s.damaged), len(s.beside), [path for _, path in s.sent])`),
    ).toBe(
      [
        ...begun(0, 0, 1),
        "1 1 {'ADDRESSES': 0, 'PASSWORDS': 0}",
        'FLUI_COPY_TAKEN=yes',
        "['gone x.db-wal', 'gone x.db', 'd ', 'f x.db']",
        "1 0 0 [b'', b'x.db']",
      ].join('\n'),
    );
  });

  it('send all of a database that is still damaged by then, once', () => {
    expect(
      withNeedles(`${DAMAGED}${TWICE}
online = lambda *_: None
damaged(b'x.db')
write(b'x.db-wal', 'some')
first()
write(b'x.db-wal', 'more')
again()`),
    ).toBe(
      [
        ...begun(0, 0, 1),
        'FLUI_COPY_TAKEN=yes',
        "['gone x.db-wal', 'gone x.db', 'f x.db', 'f x.db-wal']",
      ].join('\n'),
    );
  });

  it.each([
    ['is taken in the first reading', 'sound()', ''],
    ['is taken in the second', '', 'sound()'],
  ])(
    'leave no journal that was sent before its database was one, when that %s',
    (_what, early, late) => {
      expect(
        withNeedles(`${DAMAGED}${TWICE}
online = lambda *_: None
def sound():
    db = sqlite3.connect(beyond)
    db.execute('CREATE TABLE t(a)')
    db.commit()
    db.close()
    shutil.copyfile(beyond, root + b'/x.db')
beyond = tempfile.mkdtemp() + '/x.db'
write(b'x.db', '')
write(b'x.db-journal', 'old pages')
write(b'x.txt-journal', 'of nobody')
s.one(root, b'')
s.one(root, b'x.db-journal')
s.one(root, b'x.txt-journal')
${early}
at_rest_, at_rest = at_rest, lambda path: shutil.copyfile(path, STAGE + '/made')
s.one(root, b'x.db')
told.clear()
${late}
again()
print(sorted(path.decode() for _, path in s.sent), len(s.databases))`),
      ).toMatch(/\n\['', 'x.db', 'x.txt-journal'\] 1$/);
    },
  );

  it('send all of a damaged database whose log lies in a folder that changed too', () => {
    expect(
      withNeedles(`${DAMAGED}${TWICE}
online = lambda *_: None
os.mkdir(root + b'/a')
os.mkdir(root + b'/z')
damaged(b'a/w.db')
os.link(root + b'/a/w.db', root + b'/z/w.db')
write(b'z/w.db-wal', 'some')
first()
write(b'z/new', 'x')
again()
print(len(s.unsure))`),
    ).toMatch(/TAKEN=yes\n.*'f z\/w.db-wal'.*\n0$/);
  });

  it('leave a database that is written all the time for when nothing is', () => {
    expect(
      withNeedles(`${TWICE}
open(root + b'/w.db', 'wb').write(MAGIC + b'x' * 5000)
s.snapshot = lambda *_: False
s.one(root, b'')
s.one(root, b'w.db')
print(told, len(s.sent))
told.clear()
s.snapshot = lambda *_: None
again()`),
    ).toBe("['d '] 1\nFLUI_COPY_TAKEN=yes\n['f w.db']");
  });

  it('keep nothing when something still writes there, though all was to be stopped', () => {
    expect(
      withNeedles(`${TWICE}
write(b'a', 'old')
first()
write(b'a', 'new')
one = s.one
def meanwhile(*asked):
    one(*asked)
    write(b'a', 'newer')
s.one = meanwhile
again()`),
    ).toBe(
      [...begun(0, 0, 0), 'FLUI_COPY_REFUSED=moved', "['gone a', 'f a']"].join(
        '\n',
      ),
    );
  });

  it('do not take a file for another that had its number before', () => {
    expect(
      withNeedles(`
write(b'x', 'old')
s.one(root, b'')
s.one(root, b'x')
st = os.stat(root + b'/x')
os.remove(root + b'/x')
write(b'y', 'new')
os.link(root + b'/y', root + b'/z')
there = os.stat(root + b'/y')
s.first = {(there.st_dev, there.st_ino): (root, b'x')}
s.one(root, b'y')
s.one(root, b'z')
print(told)`),
    ).toBe("['d ', 'f x', 'f y', 'h z > y']");
  });

  it('find a password in the name of a file, and in where a link leads', () => {
    expect(
      withNeedles(`
s.finder.begin(None)
write(b'correct-horse.txt', 'x')
os.symlink('shop-db-svc/x', root + b'/l')
for path in (b'', b'correct-horse.txt', b'l'):
    s.one(root, path)
print(s.finder.told())`),
    ).toBe("{'ADDRESSES': 1, 'PASSWORDS': 1}");
  });

  it('send nothing of a folder that was a link when its turn came', () => {
    expect(
      withNeedles(`
os.mkdir(root + b'/other')
os.symlink('other', root + b'/a')
write(b'other/x', 'x')
s.one(root, b'')
s.one(root, b'a')
s.one(root, b'a/x')
print(told, len(s.unsure))`),
    ).toBe("['d ', 'l a'] 1");
  });

  it('find an address wherever a file is cut, and not in a file nobody goes by', () => {
    writeFileSync(
      join(at, 'needles'),
      needlesFile({
        addresses: ['shop-db-svc'],
        passwords: ["pä's"],
        settled: ['config/config.php'],
      }),
    );
    expect(
      python(
        VOLUME_COPY.files,
        `
f = Finder()
def see(path, *parts):
    f.begin((b'/from/0', path))
    at = 0
    for part in parts:
        f.see(at, part)
        at += len(part)
see(b'a', b'..shop-d', b'b-svc..')
see(b'b', "x=p\\u00e4's".encode())
see(b'config/config.php', b'shop-db-svc')
see(b'c', b'shop-d')
f.see(1 << 20, b'b-svc')
print([len(v) for v in f.found.values()])
see(b'a', b'now clean')
print([len(v) for v in f.found.values()])`,
      ),
    ).toBe('[1, 1]\n[0, 1]');
  });

  it('never read outside of the volume, whatever takes the place of a folder', () => {
    expect(
      python(
        VOLUME_COPY.files,
        `
import tempfile
place_of = lambda fd: here
root = os.path.realpath(os.fsencode(tempfile.mkdtemp()))
beyond = tempfile.mkdtemp()
open(beyond + '/needles', 'w').close()
os.mkdir(root + b'/a')
here, seen = root, under(root)
print(next(seen), next(seen))
os.rmdir(root + b'/a')
os.symlink(beyond, root + b'/a')
here = root + b'/a'
print(list(seen))
here = os.fsencode(beyond) + b'/needles'
try:
    opened(root, b'a/needles')
except FileNotFoundError:
    print('no')`,
      ),
    ).toBe("b'' b'a'\n[]\nno");
  });

  const TAKER = {
    'copy.py': String(RECEIVES_VOLUMES['copy.py']).replace(
      "int(os.environ['FLUI_TO_PORT'])",
      '0',
    ),
  };
  const INTO = `
import io, tempfile
place_of = lambda fd: here
root = os.path.realpath(os.fsencode(tempfile.mkdtemp()))
beyond = os.path.realpath(os.fsencode(tempfile.mkdtemp()))
here = root
what = {'u': os.getuid(), 'g': os.getgid(), 'm': 0o640, 't': 10 ** 18, 'x': []}
def coming(text):
    return io.BytesIO(HEAD.pack(0, len(text)) + text + HEAD.pack(0, 0) + b'{"s": %d}\\n' % len(text))
read = lambda path: open(path).read()
`;

  it('write a file anew, and leave what its other names have', () => {
    expect(
      python(
        TAKER,
        `${INTO}
open(root + b'/a', 'w').write('old')
os.link(root + b'/a', root + b'/b')
with Within(root + b'/a') as there:
    there.write(coming(b'newer'), what)
print(read(root + b'/a'), read(root + b'/b'), sorted(os.listdir(root)))
st = os.stat(root + b'/a')
print(oct(st.st_mode & 0o777), st.st_mtime_ns)`,
      ),
    ).toBe("newer old [b'a', b'b']\n0o640 1000000000000000000");
  });

  it('write and remove nothing through a folder that became a link', () => {
    expect(
      python(
        TAKER,
        `${INTO}
os.mkdir(root + b'/a')
os.mkdir(beyond + b'/kept')
here = root + b'/a'
there = Within(root + b'/a/kept')
os.rmdir(root + b'/a')
os.symlink(beyond, root + b'/a')
print(there.kind())
there.clear()
here = beyond
try:
    Within(root + b'/a/kept')
except Told:
    print('no')
print(os.listdir(beyond))`,
      ),
    ).toBe("None\nno\n[b'kept']");
  });

  it('count what of a file its volume did not take, and of a folder', () => {
    expect(
      python(
        TAKER,
        `${INTO}
def refused(*_, **__):
    raise OSError(errno.ENOTSUP, 'no')
os.setxattr = refused
os.posix_fadvise = lambda *_: None
os.POSIX_FADV_DONTNEED = 0
blocks = lambda fd, size: [(0, os.pread(fd, size, 0))]
opened = lambda root, path, flags=0: os.open(os.path.join(root, path) if path else root, os.O_RDONLY | flags)
full_of = lambda what: os.path.join(root, base64.b64decode(what['p'])) if what['p'] else root
line = lambda **said: json.dumps({**what, 'r': 0, 'l': None, **said}).encode() + b'\\n'
name = lambda text: base64.b64encode(text).decode()
kept = [['user.a', name(b'1')]]
text = line(p='', k='d', m=0o750, x=kept) + line(p=name(b'f'), k='f', x=kept + [['system.posix_acl_access', name(b'2')]]) + coming(b'text').getvalue() + b'{"end": true}\\n'
said = received(io.BytesIO(b'{"fills": [1]}\\n' + text), lambda _: None, [root])
print(said['files'], said.get('lost'))`,
      ),
    ).toBe('1 3');
  });

  it('take the one that knows the word, whoever else asks and says nothing', () => {
    writeFileSync(join(at, 'token'), 'the-word');
    expect(
      python(
        TAKER,
        `
lively = lambda conn: None
server = socket.create_server(('127.0.0.1', 0))
to = server.getsockname()
others = [socket.create_connection(to) for _ in range(3)]
right = socket.create_connection(to)
right.sendall(b'the-word\\nmore')
begun = time.monotonic()
conn = taken_from(server)
print(conn.recv(10), time.monotonic() - begun < 5)`,
      ),
    ).toBe("b'more' True");
  });

  it('never write outside of the volume', () => {
    const tried = ['../x', 'a/../../x', '/etc/x', 'a/..b/c']
      .map((p) => Buffer.from(p).toString('base64'))
      .map(
        (p) => `
try:
    print(full_of({'r': 0, 'p': '${p}'}).decode())
except Told:
    print('no')`,
      );
    expect(python(TAKER, tried.join('\n'))).toBe('no\nno\nno\n/to/0/a/..b/c');
  });
});
