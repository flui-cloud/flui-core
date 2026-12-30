import { execFile, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { type Server, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KafkaAdapter } from '../../../../database-console/engine/kafka.adapter';
import { compileText } from '../../../core/copy-text.core';
import { type EngineCopy, type EngineSource } from './engine-copy';
import { KAFKA_COPY, topicsOfConnect } from './kafka.core';
import { KAFKA_SCRIPT } from './kafka-script.core';
import { NATS_COPY } from './nats.core';
import { NATS_SCRIPT } from './nats-script.core';
import { OPENBAO_COPY } from './openbao.core';
import { codedWords } from '../../../testing/copy-note-words';

const GIB = 1024 ** 3;
const STACK = { components: [], installs: [] };
const direct: EngineSource['through'] = (port, work) => work(port);

const python = (script: string, then: string): unknown => {
  const { stdout, stderr } = spawnSync('python3', ['-I', '-'], {
    input: `import json, os, sys, time\nSTART = 0\nclass Told(Exception): pass\ndef refuse(why): raise SystemExit('refused ' + why)\n${script}\n${then}\n`,
    encoding: 'utf8',
  });
  if (stderr) throw new Error(stderr);
  return JSON.parse(stdout);
};

describe.each<[string, EngineCopy]>([
  ['Kafka', KAFKA_COPY],
  ['NATS', NATS_COPY],
  ['OpenBao', OPENBAO_COPY],
])('what copies %s', (_name, engine) => {
  it('is Python that can be read, run with nothing of its server', () => {
    const parsed = spawnSync(
      'python3',
      ['-c', 'import ast, sys; ast.parse(sys.stdin.read())'],
      { input: String(engine.files['copy.py']), encoding: 'utf8' },
    );
    expect(parsed.stderr).toBe('');
    expect(String(engine.files.main)).toContain('exec python3 -I');
    expect(engine.image).toMatch(/^python:.*@sha256:/);
  });

  it('is asked for by name, and starts without it otherwise', () => {
    expect(engine.holds).toBeDefined();
    expect(engine.emptyBecause).toBeDefined();
    expect(engine.takesSteps).toBeUndefined();
  });

  it('says why it stopped, whatever it stopped for', () => {
    const codes = [
      ...String(engine.files['copy.py']).matchAll(/refuse\('([a-z]+)/g),
    ].map(([, code]) => code);
    expect(codes.length).toBeGreaterThan(3);
    for (const code of [...codes, 'source', 'unreachable']) {
      expect([
        code,
        engine.whyNot(`FLUI_COPY_REFUSED=${code} it\n`),
      ]).not.toContainEqual(expect.stringMatching(/not recognise|%s/));
    }
    expect(engine.whyNot('FLUI_COPY_CUT=yes')).toContain('stopped answering');
    expect(engine.whyNot('FLUI_COPY_FAILED=Fetch 7')).toContain('(Fetch 7)');
    expect(engine.whyNot('')).toBeNull();
    expect(engine.howMuch('')).toBe('');
  });
});

describe('how Kafka is copied', () => {
  /** One message: its number, its key and its value, as a server keeps it. */
  const KEEP = `
def record(n, value):
    body = b'\\0' + written(n * 10) + written(n) + written(-1) + written(len(value)) + value + written(0)
    return written(len(body)) + body
def batch(base, numbers, last, kind=0, producer=-1, packed=None):
    records = b''.join(record(n, b'v%d' % (base + n)) for n in numbers) if packed is None else packed
    head = HEAD.pack(kind, last, 1000, 1000 + last * 10, producer, 3 if producer >= 0 else -1, 0 if producer >= 0 else -1, len(numbers))
    return struct.pack('>qiibI', base, 49 + len(records), 0, 2, checksum(head + records)) + head + records
def values(sent):
    out, at = [], 61
    for _ in range(HEAD.unpack_from(sent, 21)[7]):
        size, at = number(sent, at)
        end = at + size
        time_at = number(sent, at + 1)
        n, rest = number(sent, time_at[1])
        _, rest = number(sent, rest)
        length, rest = number(sent, rest)
        out.append([n, time_at[0], sent[rest:rest + length].decode()])
        at = end
    return out
def whole(sent):
    return struct.unpack_from('>I', sent, 17)[0] == checksum(sent[21:])
def read(reading, *all, aborted=()):
    return [(sent, unpacked) for sent, unpacked in reading.keep(b''.join(all), list(aborted))]
`;
  const kafka = (then: string) => python(KAFKA_SCRIPT + KEEP, then);

  it('gives a message the checksum it has once nobody in particular sent it', () => {
    expect(
      kafka(`
r = Reading(('t', 0), 0, 9, [])
[(plain, _)] = read(r, batch(0, [0, 1, 2], 2, 16, 77))
r = Reading(('t', 0), 0, 9, [])
[(packed, again)] = read(r, batch(0, [0, 1, 2], 2, 16 | 1, 77, os.urandom(5000)))
print(json.dumps([whole(plain), values(plain), HEAD.unpack_from(plain, 21)[4:7], whole(packed), HEAD.unpack_from(packed, 21)[0], again]))`),
    ).toEqual([
      true,
      [
        [0, 0, 'v0'],
        [1, 10, 'v1'],
        [2, 20, 'v2'],
      ],
      [-1, -1, -1],
      true,
      1,
      false,
    ]);
  });

  it('closes the places of messages that are gone, and finds where a reader was', () => {
    expect(
      kafka(`
r = Reading(('t', 0), 5, 20, [5, 8, 9, 12, 20])
sent = read(r, batch(4, [0, 1, 4], 5), batch(10, [0, 2], 3))
print(json.dumps([[values(s) for s, _ in sent], all(whole(s) for s, _ in sent), r.found, r.made]))`),
    ).toEqual([
      [
        [
          [0, 10, 'v5'],
          [1, 40, 'v8'],
        ],
        [
          [0, 0, 'v10'],
          [1, 20, 'v12'],
        ],
      ],
      true,
      { 5: 0, 8: 1, 9: 2, 12: 3 },
      4,
    ]);
  });

  it('leaves out what a transaction took back, and not what follows it', () => {
    expect(
      kafka(`
r = Reading(('t', 0), 0, 9, [])
sent = read(r, batch(0, [0, 1], 1, 16, 7), batch(2, [0], 0, 16, 8), batch(3, [0], 0, 16 | 32, 7), batch(4, [0], 0, 16, 7), aborted=[(7, 0)])
print(json.dumps([[v for _, _, v in values(s)] for s, _ in sent]))`),
    ).toEqual([['v2'], ['v4']]);
  });

  it('reads what the copy answers while it is still writing to it', () => {
    // A server whose answers nobody reads stops reading too, and both wait for ever.
    expect(
      kafka(`
class Server:
    left = most = 0
    def send(self, *request):
        self.left += 1
        self.most = max(self.most, self.left)
    def answer(self):
        self.left -= 1
        return Answer(many([0], lambda _: text('t') + many([0], lambda p: struct.pack('>ihqqq', p, 0, 0, 0, 0))))
server = Server()
writing = Writing(server, {})
for n in range(5000):
    writing.put('t', 0, b'')
writing.settle()
print(json.dumps([server.most <= 100, server.left]))`),
    ).toEqual([true, 0]);
  });

  describe('leaves behind only what cannot come, and names it', () => {
    /** Both sides, with what each topic has in it; the copy takes what `takes` says. */
    const SIDES = `
import gzip, types
time = types.SimpleNamespace(sleep=lambda s: None, monotonic=lambda: 0)
os.environ.update(FLUI_DB_HOST='a', FLUI_DB_PORT='1', FLUI_TO_HOST='b', FLUI_TO_PORT='2', FLUI_MOST_BYTES='999999')
def plain(base, *values, kind=0):
    return batch(base, range(len(values)), len(values) - 1, kind)
class Source:
    def __init__(self, held, high={}, policy={}, groups={}, own={}, later={}):
        self.held, self.high, self.policy, self.reads = held, high, policy, 0
        self.groups, self.own, self.later, self.ends = groups, own, later, 0
    def topics(self):
        return {t: [0] for t in self.held}
    def offsets(self, topics, when, committed=True):
        self.ends += when == -1 and committed
        ends = {t: self.later.get(t, self.held[t][0]) if self.ends > 1 else self.held[t][0] for t in topics}
        return {(t, 0): 0 if when == -2 else ends[t] if committed else self.high.get(t, ends[t]) for t in topics}
class Target:
    def __init__(self, takes):
        self.takes, self.rules, self.made, self.answers = takes, {}, {}, []
    def topics(self):
        return source.topics()
    def offsets(self, topics, when):
        return {(t, 0): len(self.made.get(t, [])) for t in topics}
    def send(self, api, version, *body):
        a = Answer(b''.join(body))
        a.text(), a.num('h'), a.num('i'), a.num('i')
        topic = a.text()
        a.num('i'), a.num('i')
        sent = a.bytes(a.num('i'))
        error = self.takes(topic, sent, self.rules.get(topic, {}))
        if not error:
            self.made.setdefault(topic, []).extend(['packed'] if sent[22] & 7 else [v for _, _, v in values(sent)])
        self.answers.append((topic, error))
    def answer(self):
        topic, error = self.answers.pop(0)
        return Answer(many([0], lambda _: text(topic) + many([0], lambda p: struct.pack('>ihqqq', p, error, 0, 0, 0))))
def reached(host, port, name):
    return source if name == 'source' else target
def settings(server, topics, names=None):
    # What an earlier try has loosened is still so in the copy.
    given = {**RULES, 'cleanup.policy': 'x', 'retention.ms': '5'} if server is target else source.own
    return {t: {'cleanup.policy': (source.policy.get(t, 'delete'), False), 'message.timestamp.type': ('CreateTime', False), **{n: (v, True) for n, v in given.items()}} for t in topics}
def give(server, changes):
    for t, change in changes.items():
        server.rules.setdefault(t, {}).update(change)
def anew(server, topics, given):
    for t in topics:
        server.made.pop(t, None)
        server.again = {**getattr(server, 'again', {}), t: given[t]}
def positions_of(source, topics):
    return source.groups, 0
def commit(target, group, places):
    pass
def fetched(source, readings, wait):
    source.reads += 1
    if source.reads > 200:
        raise SystemExit('for ever')
    return {r.key: (b''.join(b for b in source.held[r.key[0]][1:] if struct.unpack_from('>q', b)[0] >= r.at), []) for r in readings}
def ended():
    said = {}
    global tell
    tell = said.update
    copy()
    print(json.dumps([target.made, {k: said[k] for k in ('ARRIVAL', 'STRICT', 'OLD', 'CONNECT', 'PACKED', 'UNSEEN', 'OPEN') if said.get(k)}]))
`;
    const copied = (held: string, takes = '0') =>
      python(
        KAFKA_SCRIPT + KEEP + SIDES,
        `source = Source(${held})\ntarget = Target(lambda topic, sent, rules: ${takes})\nended()`,
      );

    it('says how many are after a transaction that does not end', () => {
      expect(
        copied(
          `{'open': [1, plain(0, 1)], 'good': [2, plain(0, 1, 1)]}, high={'open': 4}`,
        ),
      ).toEqual([{ open: ['v0'], good: ['v0', 'v1'] }, { OPEN: 'open:3' }]);
    });

    it('brings the last messages too, wherever an answer of the original is cut', () => {
      expect(
        python(
          KAFKA_SCRIPT + KEEP + SIDES,
          `source = Source({'a': [2345, *[plain(n, *range(min(100, 2345 - n))) for n in range(0, 2345, 100)]]})
target = Target(lambda topic, sent, rules: 0)
def fetched(source, readings, wait):
    source.reads += 1
    if source.reads > 200:
        raise SystemExit('for ever')
    return {r.key: (b''.join(b for b in source.held['a'][1:] if struct.unpack_from('>q', b)[0] + 99 >= r.at)[:5000], []) for r in readings}
tell = lambda said: None
copy()
print(json.dumps([target.made['a'] == ['v%d' % n for n in range(2345)], source.reads > 5]))`,
        ),
      ).toEqual([true, true]);
    });

    it('goes on without a topic that gave some of them the time they arrived', () => {
      expect(
        copied(
          `{'was': [2, plain(0, 1), plain(1, 1, kind=8)], 'good': [1, plain(0, 1)]}`,
        ),
      ).toEqual([{ good: ['v0'] }, { ARRIVAL: 'was' }]);
    });

    it('takes what the rules of a topic allowed once, and goes on without what they never would', () => {
      const old = `32 if topic == 'old' and rules.get('message.timestamp.before.max.ms') != '9223372036854775807' else 10 if topic == 'big' and rules.get('max.message.bytes') != '2147483647' else 87 if topic == 'no-key' else 0`;
      expect(
        copied(
          `{t: [1, plain(0, 1)] for t in ('old', 'big', 'no-key', 'good')}`,
          old,
        ),
      ).toEqual([
        { old: ['v0'], big: ['v0'], good: ['v0'] },
        { STRICT: 'no-key' },
      ]);
    });

    it('goes on without the connectors of a Kafka Connect Flui knows nothing of', () => {
      expect(
        copied(
          `{'theirs': [1, batch(0, [0], 0, packed=b'..connector-pay..{"properties":{"password":"x"}}')], 'mine': [1, plain(0, 1)]}, policy={'theirs': 'compact', 'mine': 'compact'}`,
        ),
      ).toEqual([{ mine: ['v0'] }, { CONNECT: 'theirs' }]);
    });

    it('ends when nothing is left right before the end', () => {
      expect(
        copied(`{'cleaned': [9, plain(0, 1)]}, policy={'cleaned': 'compact'}`),
      ).toEqual([{ cleaned: ['v0'] }, {}]);
    });

    const refused = (held: string) =>
      python(
        KAFKA_SCRIPT + KEEP + SIDES,
        `source = Source(${held})
target = Target(lambda topic, sent, rules: 0)
def refuse(why):
    print(json.dumps(why))
    sys.exit(0)
ended()`,
      );

    it('does not take what stopped coming for the end, but where later messages replace others', () => {
      expect(refused(`{'orders': [9, plain(0, 1)]}`)).toBe('incomplete');
      expect(
        refused(
          `{'cleaned': [9, plain(0, 1)]}, policy={'cleaned': 'compact'}, later={'cleaned': 4}`,
        ),
      ).toBe('incomplete');
    });

    it('looks for connectors after the first messages too, and names what it cannot read', () => {
      expect(
        copied(
          `{'late': [2, plain(0, 1), batch(1, [0], 0, packed=b'..connector-pay..{"properties":{}}')], 'zstd': [1, batch(0, [0], 0, 4, packed=b'(')], 'gzip': [2, plain(0, 1), batch(1, [0], 0, 1, packed=gzip.compress(b'..task-pay-0..{"properties":{}}'))], 'mine': [1, plain(0, 1)]}, policy={t: 'compact' for t in ('late', 'zstd', 'gzip', 'mine')}`,
        ),
      ).toEqual([{ mine: ['v0'] }, { CONNECT: 'gzip late', PACKED: 'zstd' }]);
    });

    it('takes what is packed as clients usually do, once it saw there are no connectors in it', () => {
      expect(
        copied(
          `{'snappy': [1, batch(0, [0], 0, 2, packed=b'\\x05\\x10hello')], 'lz4': [1, batch(0, [0], 0, 3, packed=b'\\x04"M\\x18\\x60\\x40\\x82\\x06\\0\\0\\0\\x50hello\\0\\0\\0\\0')], 'theirs': [1, batch(0, [0], 0, 2, packed=b'\\x1f\\x78task-pay-0 {"properties":{}} xy')], 'broken': [1, batch(0, [0], 0, 2, packed=b'\\x09\\x10hello')]}, policy={t: 'compact' for t in ('snappy', 'lz4', 'theirs', 'broken')}`,
        ),
      ).toEqual([
        { snappy: ['packed'], lz4: ['packed'] },
        { CONNECT: 'theirs', PACKED: 'broken' },
      ]);
    });

    it('names what it had no room to look at to the end, and looks at the short ones first', () => {
      expect(
        copied(
          `{'huge': [1, batch(0, [0], 0, 1, packed=gzip.compress(b'x' * (17 << 20)))], 'mine': [1, plain(0, 1)]}, policy={t: 'compact' for t in ('huge', 'mine')}`,
        ),
      ).toEqual([{ mine: ['v0'] }, { UNSEEN: 'huge' }]);
      expect(
        python(
          KAFKA_SCRIPT + KEEP + SIDES,
          `source = Source({'long': [9, plain(0, 1)], 'short': [1, plain(0, 1)], 'middle': [3, plain(0, 1)]}, policy={t: 'compact' for t in ('long', 'short', 'middle')})
target, order = Target(lambda topic, sent, rules: 0), []
def without_connectors(source, key, at, end, seconds, spent):
    order.append([key[0], seconds])
    spent.append(57 if key[0] == 'short' else 0)
    raise Aside('UNSEEN')
tell = lambda said: None
copy()
print(json.dumps(order))`,
        ),
      ).toEqual([
        ['short', 5],
        ['middle', 1.5],
        ['long', 3],
      ]);
    });

    it('gives back the settings of the original, not those an earlier try had loosened', () => {
      expect(
        python(
          KAFKA_SCRIPT + KEEP + SIDES,
          `source = Source({'good': [1, plain(0, 1)], 'no-key': [1, plain(0, 1)], 'theirs': [1, batch(0, [0], 0, 4, packed=b'(')]}, policy={'theirs': 'compact'}, own={'max.message.bytes': '7'})
target = Target(lambda topic, sent, rules: 87 if topic == 'no-key' else 0)
tell = lambda said: None
copy()
print(json.dumps([target.rules['good'], target.rules['theirs'] == target.rules['good'], target.again]))`,
        ),
      ).toEqual([
        {
          'max.message.bytes': '7',
          'message.timestamp.before.max.ms': null,
          'message.timestamp.after.max.ms': null,
          'compression.type': null,
        },
        true,
        {
          'no-key': {
            'max.message.bytes': '7',
            'cleanup.policy': 'x',
            'retention.ms': '5',
          },
        },
      ]);
    });

    it('counts the readers whose place was put there', () => {
      expect(
        python(
          KAFKA_SCRIPT + KEEP + SIDES,
          `source = Source({'good': [1, plain(0, 1)], 'was': [1, plain(0, 1, kind=8)]}, groups={'a': {('good', 0): (1, '')}, 'b': {('was', 0): (1, '')}})
target = Target(lambda topic, sent, rules: 0)
tell = lambda said: print(json.dumps(said['GROUPS']))
copy()`,
        ),
      ).toBe(1);
    });

    it('and says all of it in words', () => {
      const said = KAFKA_COPY.howMuch(
        'FLUI_COPY_DONE=yes\nFLUI_COPY_OPEN=a.b:3 c:1\nFLUI_COPY_STRICT=d\nFLUI_COPY_CONNECT=e f',
      );
      expect(said).toContain('Up to 3 messages at the end of "a.b"');
      expect(said).toContain('Up to 1 message at the end of "c"');
      expect(said).toMatch(/rules changed since.*: d\./);
      expect(said).toMatch(/passwords in them: e, f\./);
    });
  });

  it('waits when its server gives only so much in a second, and does not take it for the end', () => {
    expect(
      kafka(`
import types
slept = []
time = types.SimpleNamespace(sleep=slept.append, monotonic=lambda: 0)
class Source:
    left = 4
    def ask(self, *request):
        self.left -= 1
        head = struct.pack('>ihi', 1500 if self.left else 0, 0, 0)
        part = lambda p: struct.pack('>ihqqq', p, 0, 0, 0, 0) + many([], None) + struct.pack('>i', 2) + b'ab'
        return Answer(head + many([] if self.left else ['t'], lambda t: text(t) + many([0], part)))
got = fetched(Source(), [Reading(('t', 0), 0, 9, [])], 0)
print(json.dumps([got['t', 0][0].decode(), slept]))`),
    ).toEqual(['ab', [1.5, 1.5, 1.5]]);
  });

  it('says so when its server gives nothing at all for two minutes, and not when it is only slow', () => {
    const given = (after: number) =>
      kafka(`
import types
now = [0]
def sleep(s): now[0] += s
time = types.SimpleNamespace(sleep=sleep, monotonic=lambda: now[0])
class Source:
    def ask(self, *request):
        if now[0] > 9999:
            raise SystemExit('for ever')
        gives = now[0] >= ${after}
        part = lambda p: struct.pack('>ihqqq', p, 0, 0, 0, 0) + many([], None) + struct.pack('>i', 2) + b'ab'
        return Answer(struct.pack('>ihi', 11000, 0, 0) + many(['t'] if gives else [], lambda t: text(t) + many([0], part)))
print(json.dumps(fetched(Source(), [Reading(('t', 0), 0, 9, [])], 0)['t', 0][0].decode()))`);
    expect(given(100)).toBe('ab');
    expect(() => given(1e9)).toThrow('refused slow');
    expect(KAFKA_COPY.whyNot('FLUI_COPY_REFUSED=slow')).toMatch(
      /limits how much is read .* two minutes/,
    );
  });

  it('never asks the original for what would make a topic there', () => {
    // Who asks which server looks after a group makes the topic they are kept in.
    expect(KAFKA_SCRIPT.match(/\w+\.ask\(10,/g)).toEqual(['target.ask(10,']);
    for (const [, on] of KAFKA_SCRIPT.matchAll(
      /(\w+)\.ask\((?:8|44|0|19|20),/g,
    )) {
      expect(['target', 'server']).toContain(on);
    }
  });

  it('leaves the topics a Kafka Connect of the stack keeps its connectors in', () => {
    const text = compileText('shop-connect-x1-configs', {
      apps: [{ id: 'c', slug: 'shop-connect-x1', namespace: 'p' }] as never,
      installs: [],
      hosts: [],
      shared: [],
      sharedHosts: [],
    });
    const variables = [
      { name: 'CONFIG_STORAGE_TOPIC', secret: false, text },
      { name: 'CONNECT_OFFSET_STORAGE_TOPIC', secret: false, text: 'mine' },
      { name: 'TOPIC', secret: false, text: 'orders' },
    ];
    const found = topicsOfConnect({
      components: [
        { applicationId: 'c', slug: 'shop-connect-x1', variables },
      ] as never,
      installs: [],
    });
    expect(found).toEqual(expect.arrayContaining(['connect-configs', 'mine']));
    expect(found).toContain('shop-connect-x1-configs');
    expect(found).not.toContain('orders');
  });

  describe('is looked at', () => {
    it.each([
      ['mm2-configs.eu.internal', true],
      ['debezium_configs', true],
      ['kconnect-config', true],
      ['__amazon_msk_connect_configs_pay_1', true],
      ['their-connect-configs', true],
      ['mm2-offsets.eu.internal', false],
      ['reconnect-config', false],
      ['app-configs', false],
      ['__consumer_offsets', false],
    ])('and %s is where connectors are kept: %s', async (name, is) => {
      const { tells } = await look(
        { orders: topic(1), [name]: topic(1) },
        '9\torders-0/',
      );
      expect(tells.FLUI_LEFT.split(' ').includes(name)).toBe(is);
    });

    const topic = (high: number, type = 'CreateTime') => ({
      partitions: [{ partition: 0, low: '0', high: String(high) }],
      configs: [{ name: 'message.timestamp.type', value: type }],
    });
    const look = async (
      topics: Record<string, ReturnType<typeof topic>>,
      du: string,
      brokers = 1,
    ) => {
      const close = jest.fn();
      const spied = jest
        .spyOn(KafkaAdapter.prototype, 'connect')
        .mockReturnValue({
          clusterInfo: async () => ({ brokers: Array(brokers).fill({}) }),
          listTopics: async () =>
            ['__consumer_offsets', ...Object.keys(topics)].map((name) => ({
              name,
              partitions: 1,
              internal: name.startsWith('__'),
            })),
          describeTopic: async (name: string) => topics[name],
          close,
        } as never);
      try {
        return await KAFKA_COPY.look({
          ask: async () => du,
          env: new Map(),
          port: 9092,
          through: direct,
          stack: STACK,
        });
      } finally {
        spied.mockRestore();
        expect(close).toHaveBeenCalled();
      }
    };

    it('for the messages it would copy, and says which it would not', async () => {
      const facts = await look(
        {
          orders: topic(1200),
          audit: topic(9, 'LogAppendTime'),
          'connect-configs': topic(4),
          'their-connect-configs': topic(5),
        },
        '100\t__consumer_offsets-0/\n2048\torders-0/\n999\taudit-0/\n7\tconnect-configs-0/',
      );
      expect(facts.bytes).toBe(2 * 1024 ** 2);
      const said = codedWords(facts.noted).join('\n');
      expect(said).toContain('up to 1,200 messages in 1 topic,');
      expect(said).toMatch(/email is sent, charges are made/);
      expect(said).toMatch(/time it arrives.*: audit\./);
      expect(said).toMatch(/may have passwords.*: their-connect-configs\./);
      expect(facts.tells.FLUI_LEFT.split(' ')).toEqual(
        expect.arrayContaining(['connect-configs', 'their-connect-configs']),
      );
    });

    it('and refused when it cannot be copied in time, or runs on several servers', async () => {
      const big = `${(20 * GIB) / 1024}\torders-0/`;
      await expect(look({ orders: topic(10) }, big)).rejects.toThrow(
        /may take \d+ minutes/,
      );
      await expect(
        look({ orders: topic(6e6) }, '9\torders-0/'),
      ).rejects.toThrow(/may take \d+ minutes/);
      await expect(look({}, '', 3)).rejects.toThrow('3 servers');
      await expect(look({ orders: topic(1) }, '')).rejects.toThrow('found');
    });
  });
});

describe('how NATS is copied', () => {
  it('goes on from what a stream had read of the others, and copies it before them', () => {
    expect(
      python(
        NATS_SCRIPT,
        `
from base64 import b64encode
streams = {
    'first': {'config': {}},
    'second': {'config': {'sources': [{'name': 'first'}, {'name': 'elsewhere'}]}},
    'third': {'config': {'mirror': {'name': 'second'}}},
    'round': {'config': {'sources': [{'name': 'round'}]}},
}
class Target:
    def ask(self, what, body=None):
        raise Told('no more than what came along')
    def message(self, name, which):
        if which['seq'] == 12:
            return None
        told = {11: 'first 41 a.> >', 13: 'first 44 b.> >'}[which['seq']]
        return {'hdrs': b64encode(('NATS/1.0\\r\\nNats-Stream-Source: %s\\r\\n\\r\\n' % told).encode()).decode()}
before = {
    'config': {'sources': [{'name': 'first', 'filter_subject': 'a.>'}, {'name': 'first', 'filter_subject': 'b.>'}, {'name': 'quiet'}]},
    'sources': [{'name': 'first', 'filter_subject': 'a.>', 'seq': 40}, {'name': 'first', 'filter_subject': 'b.>', 'seq': 39}, {'name': 'quiet', 'seq': 7}],
    'state': {'last_seq': 10},
}
print(json.dumps([[depth(streams, n) for n in streams], places(Target(), 'all', before, 13)]))`,
      ),
    ).toEqual([
      [0, 1, 2, 1],
      [41, 44, 7],
    ]);
  });
});

it('sends on the last part of a NATS stream too, which is not a whole one', () => {
  expect(
    python(
      NATS_SCRIPT,
      `
parts = [os.urandom(CHUNK) for _ in range(20)] + [os.urandom(345)]
state = {'messages': 2345, 'last_seq': 2345, 'first_seq': 1}
class Source:
    box, sent, more = 'in', list(parts), []
    def ask(self, api, body=None): return {'state': state}
    def next(self): return 'in', 'on', b'', self.sent.pop(0) if self.sent else b''
    def send(self, *a): self.more.append(a)
class Target:
    box, got, said = 'out', [], []
    def ask(self, api, body=None): return {'deliver_subject': 'd', 'state': state}
    def send(self, to, chunk, reply): self.got.append(chunk); self.said.append(b'' if chunk else b'{}')
    def next(self): return 'out.r', '', b'', self.said.pop(0)
time.sleep = lambda s: None
target = Target()
said = move(Source(), target, 'a', {}, 0, 10 ** 9)
print(json.dumps([b''.join(target.got) == b''.join(parts), target.got[-1] == b'', said['BYTES'] == 20 * CHUNK + 345]))`,
    ),
  ).toEqual([true, true, true]);
});

describe('what of a NATS stream has to be there once it is put back', () => {
  const STREAM = String.raw`
from base64 import b64encode
time.sleep = lambda s: None
class Stream:
    """One with these messages: number to name."""
    def __init__(self, held, last, first=1):
        self.held, self.last, self.first, self.added, self.asked = dict(held), last, first, [], []
    def ask(self, what, body=None):
        state = {'messages': len(self.held), 'first_seq': min(self.held, default=self.last + 1), 'last_seq': self.last}
        out = [n for n in range(state['first_seq'], self.last + 1) if n not in self.held]
        state['num_deleted'] = len(out)
        state['num_subjects'] = len(set(self.held.values()))
        if body and body.get('deleted_details'):
            state['deleted'] = out
        if body and 'subjects_filter' in body:
            state['subjects'] = {s: 1 for s in self.held.values()}
        return {'state': state, 'total': len(set(self.held.values()))}
    def message(self, name, which):
        self.asked.append(which)
        found = [n for n, s in self.held.items() if which in ({'seq': n}, {'last_by_subj': s})]
        if not found:
            return None
        return {'seq': found[-1], 'subject': self.held[found[-1]], 'data': b64encode(b'v%d' % found[-1]).decode(), 'hdrs': b64encode(HEAD).decode()}
    def add(self, subject, head, body):
        self.added.append([subject, head.decode(), body.decode()])
        return True
HEAD = b''
KV = {'subjects': ['kv.>'], 'max_msgs_per_subject': 1}
def then(held, last):
    return {'first_seq': min(held), 'last_seq': last, 'messages': len(held)}
saved = {n: 'kv.%d' % n for n in range(1, 11)}
def but(*gone, **more):
    return {**{n: s for n, s in saved.items() if n not in gone}, **{int(k[1:]): v for k, v in more.items()}}
`;
  const run = (code: string) =>
    python(NATS_SCRIPT, `${STREAM}\nprint(json.dumps(${code}))`);

  it('is known at once when no fewer are there', () => {
    expect(
      run(
        `[is_whole(then(saved, 10), Stream(h, l).ask('')['state']) for h, l in [(saved, 10), ({**saved, 11: 'kv.x'}, 11), (but(9), 9), (but(4), 10), ({**but(4), 11: 'kv.x'}, 11)]]`,
      ),
    ).toEqual([true, true, false, false, false]);
  });

  it.each([
    ['taken away from both', 'but(4, 7)', 'but(4, 7)', 0],
    ['taken away from the original only', 'but(4, 7)', 'saved', 0],
    ['the oldest gone from both', 'but(1, 2)', 'but(1, 2)', 0],
    ['one not in the copy', 'saved', 'but(4)', 1],
    ['the oldest not in the copy', 'but(3)', 'but(1, 2, 3)', 2],
    ['the last not in the copy', 'but(10)', 'but(8, 9, 10)', 2],
    ['one written after it was saved', '{**saved, 11: "kv.x"}', 'saved', 0],
  ])('has lost what the original still has: %s', (_, original, copy, count) => {
    expect(
      run(
        `lost(Stream(${original}, 11 if len(${original}) > 10 else 10), Stream(${copy}, max(${copy})), 's', then(saved, 10))`,
      ),
    ).toBe(count);
  });

  it.each([
    ['as many as the original lost', 'but(4)', 'but(4)', null],
    ['more than the original lost', 'but(4)', 'but(4, 5)', 1],
    ['the last of them', 'saved', 'but(9, 10)', 2],
  ])(
    'counts them when they are too many to say which: %s',
    (_, original, copy, count) => {
      expect(
        run(
          `[globals().update(MOST_GONE=0), lost(Stream(${original}, 10), Stream(${copy}, max(${copy})), 's', then(saved, 10))][1]`,
        ),
      ).toBe(count);
    },
  );

  it('adds the last message of each name written again meanwhile, in their order', () => {
    expect(
      run(
        `[(t := Stream(but(2, 5), 10)), late(Stream({**but(2, 5, 8), 11: 'kv.5', 12: 'kv.2', 13: 'kv.8'}, 13), t, 's', KV, 1000), t.added][1:]`,
      ),
    ).toEqual([
      [2, 6, {}],
      [
        ['kv.5', '', 'v11'],
        ['kv.2', '', 'v12'],
      ],
    ]);
  });

  it('says how many names are left without', () => {
    const late = (config: string, room = 1000, before = 'pass') =>
      run(
        `[exec(${JSON.stringify(before)}, globals()), late(Stream({**but(2, 5), 11: 'kv.5', 12: 'kv.2'}, 12), Stream(but(2, 5), 10), 's', ${config}, ${room})][1]`,
      );
    expect(late('KV', 3)).toEqual([1, 3, { LOST: 1 }]);
    expect(late('{**KV, "no_ack": True}')).toEqual([0, 0, { FIXED: 2 }]);
    expect(late('{**KV, "subjects": ["other.>"]}')).toEqual([
      0,
      0,
      { FIXED: 2 },
    ]);
    expect(late('{**KV, "republish": {"dest": "x.>"}}')).toEqual([
      0,
      0,
      { SENT_ON: 2 },
    ]);
    expect(late('KV', 1000, 'MOST_LATE = 1')).toEqual([1, 3, { LOST: 1 }]);
    expect(late('KV', 1000, 'LATE_SECONDS = -1')).toEqual([0, 0, { LOST: 2 }]);
    // Too many to say which, and still known how many.
    const many = (config: string) => late(config, 1000, 'MOST_NAMES = 1');
    expect(many('KV')).toEqual([0, 0, { LOST: 2, UNSURE: 's' }]);
    expect(many('{**KV, "republish": {"dest": "x.>"}}')).toEqual([
      0,
      0,
      { SENT_ON: 2, UNSURE: 's' },
    ]);
  });

  it('is not a copy when too many names are left without', () => {
    const late = (short: number, all: number, config = 'KV', limits = '') =>
      run(
        `[globals().update(MOST_LATE=0${limits}), late(Stream({n: 'kv.%d' % n for n in range(1, ${all} + 1)}, ${all}), Stream({n: 'kv.%d' % n for n in range(${short} + 1, ${all} + 1)}, ${all}), 's', ${config}, 1000)][1]`,
      );
    expect(late(100, 10_000)).toEqual([0, 0, { LOST: 100 }]);
    expect(() => late(101, 10_000)).toThrow('refused lost 101');
    // Of fewer, more than one in ten, once there are more than three.
    expect(late(99, 1000)).toEqual([0, 0, { LOST: 99 }]);
    expect(() => late(99, 980)).toThrow('refused lost 99');
    expect(late(5, 50)).toEqual([0, 0, { LOST: 5 }]);
    expect(() => late(50, 50)).toThrow('refused lost 50');
    expect(() => late(4, 10)).toThrow('refused lost 4');
    expect(late(3, 4)).toEqual([0, 0, { LOST: 3 }]);
    // One that has none of them is not copied, however few they are.
    expect(() => late(3, 3)).toThrow('refused lost 3');
    expect(() => late(1, 1)).toThrow('refused lost 1');
    expect(late(0, 0)).toEqual([0, 0, {}]);
    expect(() => late(150, 300, '{**KV, "republish": {"dest": "x"}}')).toThrow(
      'refused sent_on 150',
    );
    expect(late(30, 300, 'KV', ', MOST_NAMES=1')).toEqual([
      0,
      0,
      { LOST: 30, UNSURE: 's' },
    ]);
    expect(() => late(2, 2, 'KV', ', MOST_NAMES=1')).toThrow('refused lost 2');
    expect(() => late(150, 300, 'KV', ', MOST_NAMES=1')).toThrow(
      'refused lost 150',
    );
    expect(NATS_COPY.whyNot('FLUI_COPY_REFUSED=lost 150')).toMatch(
      / of 150 of its names, .* less is written there/,
    );
    expect(NATS_COPY.whyNot('FLUI_COPY_REFUSED=sent_on 150')).toMatch(
      / of 150 of its names, .* sends on whatever/,
    );
  });

  it('keeps what a message says of itself, not what it told the server', () => {
    const headers = (...lines: string[]) =>
      run(
        `headers({'hdrs': b64encode(b'\\r\\n'.join([b'NATS/1.0', ${lines.map((l) => `b'${l}'`).join(', ')}, b'', b''])).decode()}).decode()`,
      );
    expect(
      headers(
        'KV-Operation: PURGE',
        'Nats-Rollup: sub',
        'Nats-Expected-Last-Subject-Sequence: 4',
      ),
    ).toBe('NATS/1.0\r\nKV-Operation: PURGE\r\n\r\n');
    expect(headers('Nats-Rollup: sub')).toBe('');
  });

  it('is told in words', () => {
    const said = NATS_COPY.howMuch!(
      [
        'FLUI_COPY_MESSAGES=2500',
        'FLUI_COPY_BYTES=900',
        'FLUI_COPY_STREAMS=2',
        'FLUI_COPY_LATE=7',
        'FLUI_COPY_LOST=1',
        'FLUI_COPY_SENT_ON=2',
        'FLUI_COPY_FIXED=3',
        'FLUI_COPY_UNSURE=a b',
        'FLUI_COPY_SECONDS=3',
        'FLUI_COPY_DONE=yes',
      ].join('\n'),
    );
    expect(said).toContain('7 messages were written again');
    expect(said).toContain('1 name written again');
    expect(said).toMatch(/2 names written again .* sends on whatever/);
    expect(said).toMatch(/3 names written again .* how their stream is set up/);
    expect(said).toContain('a, b.');
  });
});

describe('how NATS is looked at', () => {
  const stream = (name: string, more: object = {}, bytes = 1000) => ({
    name,
    config: { storage: 'file', subjects: [`${name}.>`], ...more },
    state: { messages: 5, bytes },
  });
  const look = (streams: object[], more: object = {}) =>
    NATS_COPY.look({
      ask: async () =>
        JSON.stringify({
          account_details: [
            { name: '$G', stream_detail: streams },
            { name: 'OTHER', stream_detail: [{}] },
          ],
          ...more,
        }),
      env: new Map(),
      port: 4222,
    });

  it('says how much there is and what stays behind', async () => {
    const { noted, bytes } = await look([
      stream('orders'),
      stream('ticks', { storage: 'memory' }),
    ]);
    expect(bytes).toBe(1000);
    expect(codedWords(noted).join('\n')).toMatch(/5 messages in 1 stream,/);
    expect(codedWords(noted).join('\n')).toMatch(/in memory only: ticks\./);
    expect(codedWords(noted).join('\n')).toMatch(/1 stream of other accounts/);
  });

  it.each([
    [{ subjects: ['>'] }, true],
    [{ subjects: ['*.*'] }, true],
    [{ subjects: ['*.>'] }, true],
    [{ subjects: ['*.*.*'] }, true],
    [{ subjects: ['_INBOX.>'] }, true],
    [{ subjects: ['*.created', 'orders.*.*', '*'] }, false],
    [{ subjects: null }, false],
  ])(
    'with %j is refused, as reading would write to it: %s',
    async (config, refused) => {
      const asked = look([stream('all', config)]);
      await (refused
        ? expect(asked).rejects.toThrow('everything that passes')
        : expect(asked).resolves.toBeDefined());
      const [subject] = config.subjects ?? [];
      if (!subject) return;
      expect(
        python(
          NATS_SCRIPT,
          `print(json.dumps(any(meets(${JSON.stringify(subject)}, b) for b in ('_INBOX.x', '_INBOX.x.1'))))`,
        ),
      ).toBe(refused);
    },
  );

  it.each([
    ['$JS.EVENT.ADVISORY.>', true],
    ['$JS.EVENT.ADVISORY.API', true],
    ['$JS.EVENT.ADVISORY.STREAM.*.orders', true],
    ['$JS.EVENT.ADVISORY.CONSUMER.*.>', true],
    ['$JS.API.>', true],
    ['$JS.EVENT.ADVISORY.CONSUMER.MAX_DELIVERIES.>', false],
    ['$JS.EVENT.METRIC.>', false],
  ])(
    'on %s is refused by name, as the server tells there of what is asked of it: %s',
    async (subject, refused) => {
      const asked = look([
        stream('orders'),
        stream('audit', { subjects: [subject] }),
      ]);
      await (refused
        ? expect(asked).rejects.toThrow(/^"audit" keeps what the server says/)
        : expect(asked).resolves.toBeDefined());
      expect(
        python(
          NATS_SCRIPT,
          `print(json.dumps(any(meets(${JSON.stringify(subject)}, own) for own in OWN)))`,
        ),
      ).toBe(refused);
    },
  );

  it('is refused when it is too much, keeps nothing or runs on several servers', async () => {
    await expect(look([stream('a', {}, 5 * GIB)])).rejects.toThrow('4.0 GB');
    await expect(look([])).rejects.toThrow('no streams');
    await expect(look([stream('a')], { meta_cluster: {} })).rejects.toThrow(
      'more than one server',
    );
  });
});

describe('how OpenBao is copied', () => {
  const VALUE = 'hunter22-é-12345678901234567890';
  /** Enough of one to hold secrets with their versions. */
  const vault = async (token: string, sealed = false) => {
    const mounts: Record<string, object> = {
      'sys/': { type: 'system', options: null, description: '' },
      'secret/': { type: 'kv', options: { version: '2' }, description: '' },
      ...(token === 'old'
        ? { 'database/': { type: 'database', options: null, description: '' } }
        : {}),
    };
    const kept = new Map<string, Array<{ data?: string; gone?: true }>>();
    const rules = new Map<string, string>();
    const reached = new Map<string, number>();
    const inner: string[] = [];
    const detailed = { on: true, denied: '' };
    const reachedBy = (name: string) =>
      reached.get(name) ?? kept.get(name)?.length ?? 0;
    const asked: string[] = [];
    const server = createServer((req, res) => {
      const url = new URL(req.url, 'http://x');
      const path = decodeURIComponent(url.pathname).replace('/v1/', '');
      const how =
        req.method === 'LIST' || url.searchParams.has('list')
          ? 'LIST'
          : req.method;
      asked.push(`${how} ${path}`);
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => {
        const end = (status: number, said = '') => {
          res.statusCode = status;
          res.end(said);
        };
        const data = (of: unknown) => end(200, JSON.stringify({ data: of }));
        if (path === 'sys/seal-status')
          return end(200, JSON.stringify({ sealed, initialized: true }));
        if (req.headers['x-vault-token'] !== token) return end(403);
        if (path === 'sys/mounts') return data(mounts);
        if (path === 'sys/namespaces') return data({ keys: inner });
        if (path === 'sys/policies/acl')
          return data({ keys: [...rules.keys()] });
        const [, rule] = /^sys\/policies\/acl\/(.+)$/.exec(path) ?? [];
        if (rule) {
          if (how === 'GET') return data({ policy: rules.get(rule) });
          rules.set(rule, JSON.parse(body).policy);
          return end(204);
        }
        const [, part, name] =
          /^secret\/(metadata|detailed-metadata|data|destroy|config)\/?(.*)$/.exec(
            path,
          ) ?? [];
        if (part === 'config') return how === 'GET' ? data({}) : end(204);
        const versions = kept.get(name) ?? [];
        if (part === 'detailed-metadata' && !detailed.on) return end(404);
        if (detailed.denied && path.startsWith(detailed.denied))
          return end(403);
        if (part?.endsWith('metadata') && how === 'LIST') {
          const inside = [...kept.keys()].filter((k) => k.startsWith(name));
          const names = inside.map((k) =>
            k.slice(name.length).replace(/\/.*/, '/'),
          );
          if (!names.length) return end(404);
          const info = names.map((k) => [
            k,
            k.endsWith('/')
              ? {}
              : { current_version: reachedBy(`${name}${k}`) },
          ]);
          return data({
            keys: [...new Set(names)],
            ...(part === 'metadata'
              ? {}
              : { key_info: Object.fromEntries(info) }),
          });
        }
        if (part === 'metadata' && how === 'GET') {
          return data({
            current_version: reachedBy(name),
            custom_metadata: { team: 'pay' },
            versions: Object.fromEntries(
              versions.map((v, i) => [
                i + 1,
                { destroyed: !!v.gone, deletion_time: '' },
              ]),
            ),
          });
        }
        if (part === 'metadata') return end(204);
        if (part === 'destroy') {
          for (const n of JSON.parse(body).versions)
            versions[n - 1] = { gone: true };
          return end(204);
        }
        if (how === 'GET') {
          const { data: value } =
            versions[Number(url.searchParams.get('version')) - 1] ?? {};
          return value
            ? end(200, `{"data":{"data":${value},"metadata":{}}}`)
            : end(404);
        }
        if (part !== 'data') return end(404);
        const [, cas, value] = /"cas":(\d+)\},"data":(.*)\}$/s.exec(body);
        if (Number(cas) !== versions.length) return end(400, VALUE);
        kept.set(name, [...versions, { data: value }]);
        return end(200, '{}');
      });
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    open.push(server);
    const { port } = server.address() as AddressInfo;
    return { port, kept, rules, asked, reached, inner, detailed };
  };
  const open: Server[] = [];
  afterEach(() => open.splice(0).forEach((s) => s.close()));

  const original = async (sealed = false) => {
    const from = await vault('old', sealed);
    from.kept.set('pay/stripe?a b', [
      { data: `{"key":"${VALUE}","n":12345678901234567890}` },
      { gone: true },
      { data: '{"key":"third"}' },
    ]);
    from.rules.set('root', '');
    from.rules.set('reads', 'path "secret/*" {}');
    return from;
  };
  const copied = async (
    from: { port: number },
    to: { port: number },
    token = 'old',
  ) => {
    const at = mkdtempSync(join(tmpdir(), 'flui-'));
    try {
      const files = {
        ...OPENBAO_COPY.files,
        ...OPENBAO_COPY.signIn(
          new Map([['OPENBAO_TOKEN', 'new']]),
          new Map([['OPENBAO_TOKEN', token]]),
        ),
      };
      for (const [name, body] of Object.entries(files)) {
        writeFileSync(join(at, name), String(body));
      }
      return await new Promise<{ said: string; code: number }>((done) =>
        execFile(
          'python3',
          ['-I', join(at, 'copy.py')],
          {
            env: {
              ...process.env,
              FLUI_FILES: at,
              FLUI_DB_HOST: '127.0.0.1',
              FLUI_DB_PORT: String(from.port),
              FLUI_TO_HOST: '127.0.0.1',
              FLUI_TO_PORT: String(to.port),
            },
          },
          (error, stdout, stderr) =>
            done({ said: stdout + stderr, code: Number(error?.code ?? 0) }),
        ),
      );
    } finally {
      rmSync(at, { recursive: true });
    }
  };

  it('brings every version letter for letter, and nothing that signs in', async () => {
    const [from, to] = [await original(), await vault('new')];
    const { said, code } = await copied(from, to);
    expect([said, code]).toEqual([
      expect.stringContaining('FLUI_COPY_DONE=yes'),
      0,
    ]);
    expect(to.kept).toEqual(from.kept);
    expect([...to.rules]).toEqual([['reads', 'path "secret/*" {}']]);
    expect(from.asked.filter((a) => !/^(GET|LIST) /.test(a))).toEqual([]);
    expect(to.asked.join('\n')).not.toMatch(/database|auth|token|snapshot/);
    expect(said).not.toMatch(/hunter22|stripe|old|new/);
    expect(OPENBAO_COPY.howMuch(said)).toBe(
      '1 secret with all their versions, and 1 access rule.',
    );
  });

  it('says nothing of a secret when it is refused', async () => {
    const [from, to] = [await original(), await vault('new')];
    to.kept.set('pay/stripe?a b', [{ data: '{}' }]);
    const { said, code } = await copied(from, to);
    expect(code).toBe(5);
    expect(said).toBe('FLUI_COPY_FAILED=POST 400\n');
    const denied = await copied(from, to, 'other');
    expect(OPENBAO_COPY.whyNot(denied.said)).toContain('no longer accepts');
  });

  const look = (port: number, env = new Map([['OPENBAO_TOKEN', 'old']])) =>
    OPENBAO_COPY.look({
      ask: async () => '2048\t/openbao/data',
      env,
      port,
      through: direct,
    });

  it('is looked at without asking for any secret, and says what stays behind', async () => {
    const from = await original();
    const { noted, bytes, tells } = await look(from.port);
    expect(bytes).toBe(2 * 1024 ** 2);
    expect(from.asked.join('\n')).not.toMatch(/secret\/data/);
    expect(codedWords(noted).join('\n')).toMatch(/1 secret of the original/);
    expect(codedWords(noted).join('\n')).toMatch(
      /in other systems.*: database \(database\)/,
    );
    expect(codedWords(noted).join('\n')).not.toMatch(/exact/i);
    expect(JSON.stringify(tells)).not.toContain('old');
    from.inner.push('team-a/');
    expect(codedWords((await look(from.port)).noted).pop()).toBe(
      'it has 1 namespace inside, and what is in it is not copied.',
    );
  });

  it.each([true, false])(
    'learns how often each was written folder by folder, when its server says it: %s',
    async (on) => {
      const from = await original();
      from.detailed.on = on;
      from.kept.set('pay/other', [{ data: '{}' }]);
      from.reached.set('pay/other', 400_000);
      await expect(look(from.port)).rejects.toThrow(
        /2 secrets, written 400,003 times/,
      );
      expect(
        from.asked.filter((a) => /^GET secret\/metadata/.test(a)),
      ).toHaveLength(on ? 0 : 2);
    },
  );

  it.each(['secret/detailed-metadata', 'secret/detailed-metadata/pay'])(
    'asks one by one when its token may not see a folder at once: %s',
    async (denied) => {
      const from = await original();
      from.detailed.denied = denied;
      from.reached.set('pay/stripe?a b', 400_000);
      await expect(look(from.port)).rejects.toThrow(
        /1 secret, written 400,000 times/,
      );
      from.detailed.denied = 'secret/';
      await expect(look(from.port)).rejects.toThrow('no longer accepts');
    },
  );

  it('is refused when it is locked, was never opened, or does not know its token', async () => {
    const [locked, opened] = [await original(true), await original()];
    await expect(look(locked.port)).rejects.toThrow('It is locked');
    await expect(look(opened.port, new Map())).rejects.toThrow('no way in');
    await expect(
      look(opened.port, new Map([['OPENBAO_TOKEN', 'other']])),
    ).rejects.toThrow('no longer accepts');
  });

  it('is refused before anything is read when its secrets changed too many times to copy in time', async () => {
    const from = await original();
    from.reached.set('pay/stripe?a b', 400_000);
    await expect(look(from.port)).rejects.toThrow(
      /written 400,000 times in all.* may take 67 minutes/,
    );
    expect(from.asked.join('\n')).not.toMatch(/secret\/data/);
  });

  it('has the tokens of both sides, or does not begin', () => {
    const token = new Map([['OPENBAO_TOKEN', 'x']]);
    expect(OPENBAO_COPY.signIn(token, new Map())).toBeNull();
    expect(OPENBAO_COPY.signIn(new Map(), token)).toBeNull();
  });
});
