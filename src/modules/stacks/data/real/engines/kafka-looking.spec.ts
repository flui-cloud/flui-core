import { spawnSync } from 'node:child_process';
import { KAFKA_SCRIPT } from './kafka-script.core';
import { KAFKA_COPY } from './kafka.core';

/** The script as it is, with a server that has the batches of `held` and says where they begin. */
const looked = (then: string): unknown => {
  const { stdout, stderr } = spawnSync('python3', ['-I', '-'], {
    input: `import json, os, sys, time, gzip
START = 0
class Told(Exception): pass
def refuse(why): raise SystemExit('refused ' + why)
${KAFKA_SCRIPT}
def batch(base, body, kind=0):
    return struct.pack('>qiibI', base, 49 + len(body), -1, 2, 0) + HEAD.pack(kind, 0, 0, 0, -1, -1, -1, 1) + body
def record(key, value):
    body = b'\\0' + written(0) + written(0) + written(len(key)) + key + written(len(value)) + value + written(0)
    return written(len(body)) + body
class Source:
    def __init__(self, *held, first=0):
        self.held, self.first = held, first
    def offsets(self, topics, when, committed=True):
        return {('t', 0): self.first}
def fetched(source, readings, wait):
    at = readings[0].at
    if at < source.first:
        return {('t', 0): None}
    return {('t', 0): (next((b for b in source.held if struct.unpack_from('>q', b)[0] >= at), b''), [])}
def look(source, end, seconds=5, spent=None):
    try:
        without_connectors(source, ('t', 0), 0, end, seconds, [] if spent is None else spent)
        return 'none'
    except Aside as why:
        return str(why)
THEIRS = b'connector-pay {"properties":{"password":"x"}}'
${then}
`,
    encoding: 'utf8',
  });
  if (stderr) throw new Error(stderr);
  return JSON.parse(stdout);
};

describe('a topic that may be where a Kafka Connect keeps passwords', () => {
  it('is copied only when all of it was looked at', () => {
    expect(
      looked(`
half = gzip.compress(b'x' * (9 << 20))
print(json.dumps([
    look(Source(batch(0, half, 1)), 1),
    look(Source(batch(0, half, 1), batch(1, half, 1)), 2),
    look(Source(batch(0, gzip.compress(b'x' * (17 << 20) + THEIRS), 1)), 1),
    look(Source(batch(0, b'x'), batch(1, THEIRS)), 2, seconds=0),
    look(Source(batch(0, b'x')[:-1]), 1),
]))`),
    ).toEqual(['none', 'UNSEEN', 'UNSEEN', 'TIME', 'UNSEEN']);
  });

  it('is copied when its end was reached with nothing to spare', () => {
    expect(
      looked(`
exact = b'x' * (16 << 20)
print(json.dumps([
    look(Source(batch(0, exact)), 1),
    look(Source(batch(0, gzip.compress(exact), 1)), 1),
    look(Source(batch(0, gzip.compress(exact + b'x'), 1)), 1),
    look(Source(batch(0, exact), batch(1, b'')), 2),
    look(Source(batch(0, exact), batch(1, b'x')), 2),
    look(Source(batch(0, b'x')), 1, seconds=0),
    look(Source(batch(0, gzip.compress(exact), 1)), 1, seconds=0),
]))`),
    ).toEqual(['none', 'none', 'UNSEEN', 'none', 'UNSEEN', 'none', 'TIME']);
  });

  it('is found by its key, however long the name of a connector is', () => {
    expect(
      looked(`
def one(key, value=b'{"properties":{"password":"x"}}', codec=0):
    body = record(b'a', b'b') + record(key, value) + record(b'c', b'd')
    return look(Source(batch(0, gzip.compress(body) if codec else body, codec)), 1)
print(json.dumps([
    [one(name + b'n' * long, codec=c) for name in (b'connector-', b'task-') for long in (1, 298, 299, 306, 5000) for c in (0, 1)] == ['CONNECT'] * 20,
    one(b'orders-' + b'n' * 400), one(b'n' * 400 + b'connector-pay' + b'n' * 400),
    one(b'connector-' + b'n' * 400, b'{"state":"x"}'),
    look(Source(batch(0, b'?' * 400 + b'{"properties":')), 1),
]))`),
    ).toEqual([true, 'none', 'none', 'none', 'PACKED']);
  });

  it('has a second turn with the time that is left, when its first was too short', () => {
    expect(
      looked(`
def turns(needs):
    order = []
    def one(source, key, at, end, seconds, spent):
        order.append([key[0], round(seconds, 2)])
        spent.append(min(seconds, needs[key[0]]))
        if seconds < needs[key[0]]:
            raise Aside('TIME')
    globals()['without_connectors'] = one
    first = {(t, 0): 0 for t in needs}
    found = connectors(None, {t: [0] for t in needs}, first, {**first, **{(t, 0): 20 for t in needs if t[0] == 's'}})
    return found, order
large = {'l%d' % n: 1.6 for n in range(5)}
found, order = turns({**large, **{'s%d' % n: 0.01 for n in range(100)}})
slow, again = turns({'l': 9})
many_, all_ = turns({'l%d' % n: 4 for n in range(60)})
print(json.dumps([
    found, order[0][1], order[105:], slow, again,
    len(many_), set(many_.values()) == {'UNSEEN'}, len(all_) < 121,
]))`),
    ).toEqual([
      {},
      0.57,
      [0, 1, 2, 3, 4].map((n) => [`l${n}`, 5]),
      { l: 'UNSEEN' },
      [['l', 5]],
      60,
      true,
      true,
    ]);
  });

  it('is looked at to the end where messages are gone, before it or meanwhile', () => {
    expect(
      looked(`
print(json.dumps([
    look(Source(batch(0, b'x')), 9),
    look(Source(batch(5, b'x'), first=5), 6),
    look(Source(batch(5, THEIRS), first=5), 6),
]))`),
    ).toEqual(['none', 'none', 'CONNECT']);
  });

  it('counts the time of those it leaves out too', () => {
    expect(
      looked(`
import types
clock = iter(range(1000))
time = types.SimpleNamespace(monotonic=lambda: next(clock))
spent = []
print(json.dumps([look(Source(batch(0, b'x'), batch(1, b'x')), 2, 1, spent), sum(spent) > 0]))`),
    ).toEqual(['TIME', true]);
  });

  it('does not keep the search busy, whatever is in it', () => {
    expect(
      looked(`
def took(body, seconds, key=b'k'):
    body = record(key, body)
    began = time.monotonic()
    return [look(Source(batch(0, body)), 1, seconds), time.monotonic() - began < seconds + 1]
most = (16 << 20) - 100
print(json.dumps([
    took((b'task-' * (most // 5)), 2),
    took((b'{"properties":' * (most // 14)), 0.05),
    took((b'task-' * 1000 + b'\\n{"properties":'), 2),
    took(b'{"properties":' + b'connector-' + b'x' * 300 + b'{"properties":', 2),
    took(b'connector-' + b'x' * 400 + b'{"properties":', 2),
    took(b'task-{"properties":', 2),
    took(b'{"properties":', 2, b'task-' * (most // 5)),
]))`),
    ).toEqual([
      ['none', true],
      ['TIME', true],
      ['CONNECT', true],
      ['CONNECT', true],
      ['none', true],
      ['none', true],
      ['CONNECT', true],
    ]);
  });

  it('is looked into past the first of what gzip put one after the other', () => {
    expect(
      looked(`
def read(data, most=1 << 24, seconds=5):
    out = unpacked(1, data, most, time.monotonic() + seconds)
    return None if out is None else bytes(out)
a, b = gzip.compress(b'first '), gzip.compress(THEIRS)
large = os.urandom(200000)
began = time.monotonic()
many_of_them = read(gzip.compress(b'') * 50000 + b)
print(json.dumps([
    look(Source(batch(0, a + b, 1)), 1),
    read(a + b) == b'first ' + THEIRS,
    read(gzip.compress(large) + b) == large + THEIRS,
    many_of_them == THEIRS and time.monotonic() - began < 4,
    len(read(gzip.compress(b'x' * 600) * 3, 1000)),
    read(a + b[:-3]), read(a + b'not that'), read(a[:-3]),
]))`),
    ).toEqual(['CONNECT', true, true, true, 1000, null, null, null]);
  });

  it('is named, with why, when it was not looked at to the end', () => {
    expect(
      KAFKA_COPY.howMuch('FLUI_COPY_DONE=yes\nFLUI_COPY_UNSEEN=prices stock'),
    ).toMatch(
      /Without their messages, because .*16 MB.*looking at them took more than a few seconds.*passwords.*: prices, stock\./,
    );
  });
});

describe('the settings of a topic, asked for while the copy still answers', () => {
  it('are not taken for one of those answers', () => {
    expect(
      looked(`
class Server(Broker):
    def __init__(self):
        self.order, self.asked = [], []
    def send(self, api, version, *body):
        self.asked.append(api)
        self.order.append(api)
    def answer(self):
        if self.order.pop(0) == 0:
            return Answer(many(['orders'], lambda t: text(t) + many([0], lambda p: struct.pack('>ihqqq', p, 0, 0, 0, 0))))
        return Answer(struct.pack('>i', 0) + many(['orders'], lambda t: struct.pack('>h', 0) + text(None) + struct.pack('>b', 2) + text(t)))
server, aside = Server(), {}
writing = Writing(server, aside)
for n in range(3):
    writing.put('orders', 0, b'')
writing.put_unpacked('orders', 0, b'', 2)
writing.put('orders', 0, b'')
writing.put_unpacked('orders', 0, b'', 1)
writing.settle()
print(json.dumps([server.asked, server.order, aside]))`),
    ).toEqual([[0, 0, 0, 44, 0, 0, 44, 0], [], {}]);
  });
});

describe('what has to be packed in another way to be numbered again', () => {
  it('is left in one that every client can read', () => {
    expect(
      looked(`
def give(server, changes):
    packed.append(changes['orders']['compression.type'])
packed = []
for codec in (1, 2, 3, 4):
    writing = Writing(None, {})
    writing.insist = lambda topic, p, batch: None
    writing.put_unpacked('orders', 0, b'', codec)
print(json.dumps(packed))`),
    ).toEqual(['uncompressed', 'gzip', 'gzip', 'gzip']);
  });
});
