import { KAFKA_BATCHES } from './kafka-batches.core';
import { KAFKA_CONNECTORS } from './kafka-connectors.core';
import { KAFKA_PROTOCOL } from './kafka-protocol.core';

/**
 * What the job runs. It asks the original as any reader does but in no group, so
 * nothing of it is kept there, and it never writes to it.
 */
export const KAFKA_SCRIPT = String.raw`${KAFKA_PROTOCOL}


${KAFKA_BATCHES}


class Reading:
    def __init__(self, key, at, end, positions):
        self.key, self.at, self.start, self.end = key, at, at, end
        self.gone = set()
        self.made = 0
        self.waiting = sorted(positions)
        self.found = {}

    def keep(self, records, aborted):
        """What is sent on, in order, and how it is packed when it has to be numbered again."""
        for base, batch in batches(records):
            kind, delta, _, _, producer, _, _, count = HEAD.unpack_from(batch, 21)
            last = base + delta
            if last < self.at:
                continue
            while aborted and aborted[0][1] <= last:
                self.gone.add(aborted.pop(0)[0])
            self.at = last + 1
            if kind & CONTROL:
                self.gone.discard(producer)
                continue
            if not count or kind & 16 and producer in self.gone:
                continue
            if kind & 8:
                raise Aside('ARRIVAL')
            sent, made, had = as_new(batch, self.start - base)
            while self.waiting and self.waiting[0] <= last:
                at = self.waiting.pop(0)
                if had is None and base < at and delta + 1 != count:
                    raise Aside('UNCLEAR')
                self.found[at] = self.made + (max(at - base, 0) if had is None else bisect_left(had, at - base))
            self.made += made
            if made:
                yield sent, delta + 1 != count and kind & CODEC


MIB = 1024 ** 2


def positions_of(source, topics):
    a = source.ask(16, 0)
    if a.num('h'):
        raise Told('ListGroups')
    groups = a.many(lambda: (a.text(), a.text()))
    found, left = {}, 0
    for name, kind in groups:
        if kind == 'connect':
            continue
        if kind == 'share':
            left += 1
            continue
        a = source.ask(9, 2, text(name), struct.pack('>i', -1))
        places = {}

        def topic():
            t = a.text()

            def part():
                p, at, note, error = a.num('i'), a.num('q'), a.text(), a.num('h')
                if error:
                    raise Told('OffsetFetch %d' % error)
                if at >= 0 and p in topics.get(t, []):
                    places[t, p] = (at, note)

            a.many(part)

        a.many(topic)
        if a.num('h'):
            raise Told('OffsetFetch')
        if places:
            found[name] = places
    return found, left


def commit(target, group, places):
    for _ in range(30):
        a = target.ask(10, 0, text(group))
        if not a.num('h'):
            break
        time.sleep(1)
    by = {}
    for (topic, p), (at, note) in places.items():
        by.setdefault(topic, []).append((p, at, note))
    for _ in range(30):
        a = target.ask(8, 2, text(group), struct.pack('>i', -1), text(''), struct.pack('>q', -1), many(list(by.items()), lambda t: text(t[0]) + many(t[1], lambda p: struct.pack('>iq', p[0], p[1]) + text(p[2]))))
        errors = {e for _, parts in a.many(lambda: (a.text(), a.many(lambda: (a.num('i'), a.num('h'))))) for _, e in parts}
        if errors == {0}:
            return
        # It is still reading what it keeps of its readers.
        if not errors <= {0, 14, 15, 16}:
            break
        time.sleep(1)
    raise Told('OffsetCommit %s' % errors)


def reached(host, port, name):
    for _ in range(30):
        try:
            return Broker(host, port)
        except OSError:
            time.sleep(2)
    refuse(name)


def settings(server, topics, names=None):
    """Of each topic, by name: the value of a setting, and whether it was given to that topic."""
    if not topics:
        return {}
    wanted = struct.pack('>i', -1) if names is None else many(names, text)
    a = server.ask(32, 1, many(sorted(topics), lambda t: struct.pack('>b', 2) + text(t) + wanted), b'\0')
    a.num('i')

    def one():
        if a.num('h'):
            raise Told('DescribeConfigs')
        a.text(), a.num('b')
        topic = a.text()
        found = a.many(lambda: (a.text(), a.text(), a.num('b'), a.num('b'), a.num('b'), a.many(lambda: (a.text(), a.text(), a.num('b')))))
        return topic, {name: (value, source == 1) for name, value, _, source, _, _ in found}

    return dict(a.many(one))


def give(server, changes):
    """To each topic these settings. None: as if it was never given."""
    def one(change):
        name, value = change
        return text(name) + struct.pack('>b', 1 if value is None else 0) + text(value)

    if not changes:
        return
    a = server.ask(44, 0, many(list(changes.items()), lambda t: struct.pack('>b', 2) + text(t[0]) + many(list(t[1].items()), one)), b'\0')
    a.num('i')
    if any(a.many(lambda: (a.num('h'), a.text(), a.num('b'), a.text())[0])):
        raise Told('AlterConfigs')


def anew(target, topics, given):
    """Made again as they were, for what was put there before it was known that the rest would not follow."""
    if not topics:
        return
    a = target.ask(20, 1, many(sorted(topics), text), struct.pack('>i', 60000))
    a.num('i')
    if any(a.many(lambda: (a.text(), a.num('h'))[1])):
        raise Told('DeleteTopics')
    left = dict(topics)
    for _ in range(60):
        a = target.ask(19, 2, many(sorted(left), lambda t: text(t) + struct.pack('>ih', len(topics[t]), 1) + many([], None) + many(list(given[t].items()), lambda c: text(c[0]) + text(c[1]))), struct.pack('>ib', 60000, 0))
        a.num('i')
        said = a.many(lambda: (a.text(), a.num('h'), a.text()))
        if any(error not in (0, 36) for _, error, _ in said):
            break
        # One that is still going is there until it is gone.
        left = {t: topics[t] for t, error, _ in said if error}
        if not left:
            return
        time.sleep(0.5)
    raise Told('CreateTopics')


MOST_HELD = 120


def fetched(source, readings, wait):
    """What there is from where each of them is, and what of it was taken back."""
    by = {}
    for r in readings:
        by.setdefault(r.key[0], []).append(r)
    request = (1, 10, struct.pack('>iiiibii', -1, wait, 1, 16 * MIB, 1, 0, -1), many(list(by.items()), lambda t: text(t[0]) + many(t[1], lambda r: struct.pack('>iiqqi', r.key[1], -1, r.at, -1, 2 * MIB))), many([], None))

    def topic():
        name = a.text()

        def part():
            p, error = a.num('i'), a.num('h')
            a.num('q'), a.num('q'), a.num('q')
            aborted = sorted(a.many(lambda: (a.num('q'), a.num('q'))), key=lambda x: x[1])
            records = a.bytes(a.num('i')) or b''
            if error == 3:
                refuse('removed')
            if error not in (0, 1):
                raise Told('Fetch %d' % error)
            # What it kept long enough may go while it is read.
            found[name, p] = None if error else (records, aborted)

        a.many(part)

    since = time.monotonic()
    while True:
        found, a = {}, source.ask(*request)
        held = a.num('i')
        a.num('h'), a.num('i')
        a.many(topic)
        if found or not held:
            return found
        # It gives only so much in a second, and may never give what is larger than that.
        if time.monotonic() - since >= MOST_HELD:
            refuse('slow')
        time.sleep(held / 1000)


# What the original took once, and would not take again when it was told otherwise since.
RULES = {
    'max.message.bytes': '2147483647',
    'message.timestamp.before.max.ms': '9223372036854775807',
    'message.timestamp.after.max.ms': '9223372036854775807',
}
LOOSENED = (*RULES, 'compression.type')
TOO_LARGE, TOO_OLD, NOT_VALID = 10, 32, 87


class Writing:
    def __init__(self, server, aside):
        self.server, self.aside = server, aside
        self.waiting, self.packed, self.begun = 0, {}, set()

    def send(self, topic, p, batch):
        self.server.send(0, 7, text(None), struct.pack('>hi', -1, 60000), many([p], lambda p: text(topic) + many([p], lambda p: struct.pack('>ii', p, len(batch)) + batch)))
        self.waiting += 1

    def put(self, topic, p, batch):
        if topic not in self.begun:
            return self.insist(topic, p, batch)
        self.send(topic, p, batch)
        # A server whose answers are not read stops reading in turn.
        while self.waiting >= 100:
            self.accept(*self.error())

    def insist(self, topic, p, batch):
        """It is a moment before a server knows what it was just told."""
        self.settle()
        self.begun.add(topic)
        for _ in range(40):
            self.send(topic, p, batch)
            topic, error = self.error()
            if error not in (-1, TOO_LARGE, TOO_OLD):
                break
            time.sleep(0.25)
        self.accept(topic, error)

    def error(self):
        self.waiting -= 1
        a = self.server.answer()
        [(topic, [(_, error, _, _, _)])] = a.many(lambda: (a.text(), a.many(lambda: (a.num('i'), a.num('h'), a.num('q'), a.num('q'), a.num('q')))))
        return topic, error

    def settle(self):
        while self.waiting:
            self.accept(*self.error())

    def accept(self, topic, error):
        if error == 56:
            refuse('room')
        if error in (TOO_LARGE, TOO_OLD, NOT_VALID):
            self.aside.setdefault(topic, 'STRICT')
        elif error:
            raise Told('Produce %d' % error)

    def put_unpacked(self, topic, p, batch, codec):
        """A server numbers what is packed again only when it has to pack it in another way."""
        # Answers come in the order of what was asked, on the one connection there is.
        self.settle()
        # Gzip is all that some clients can unpack.
        other = 'uncompressed' if codec == 1 else 'gzip'
        if self.packed.get(topic) != other:
            give(self.server, {topic: {'compression.type': other}})
            self.packed[topic] = other
        self.insist(topic, p, batch)


${KAFKA_CONNECTORS}


def ends(source, topics):
    """
    Where each of them ends, and how many messages of which are after a
    transaction that does not: nobody can tell yet whether those before are true.
    """
    last = source.offsets(topics, -1, committed=False)
    for _ in range(10):
        end = source.offsets(topics, -1)
        behind = {}
        for key, at in last.items():
            if end[key] < at:
                behind[key[0]] = behind.get(key[0], 0) + at - end[key]
        if not behind:
            break
        time.sleep(1)
    return end, behind


def unclear(source, first, groups):
    """
    Topics that begin, or that a reader has reached, somewhere in what is packed
    with some of it gone. What comes after cannot be told from what is before.
    """
    places = {(key, at) for key, at in first.items() if at}
    places |= {(key, at) for group in groups.values() for key, (at, _) in group.items() if key in first and at > first[key]}
    found = set()
    for key, at in sorted(places):
        if key[0] in found:
            continue
        for base, batch in batches(beginning(source, key, at)):
            kind, delta, *_, count = HEAD.unpack_from(batch, 21)
            if base < at <= base + delta and kind & CODEC and (at == first[key] or delta + 1 != count):
                found.add(key[0])
            break
    return found


def is_compact(told):
    return 'compact' in told['cleanup.policy'][0]


def unread(source, todo, told):
    """
    Those that have more to read, when nothing came for a while. Where later
    messages replace others there may be none left right before an end, and only there.
    """
    parts = {}
    for r in todo:
        parts.setdefault(r.key[0], []).append(r.key[1])
    first, end = source.offsets(parts, -2), source.offsets(parts, -1)
    more = []
    for r in todo:
        moved_on = first[r.key] > r.at
        r.at = max(r.at, first[r.key])
        if r.at >= r.end:
            continue
        if not moved_on and (not is_compact(told[r.key[0]]) or end[r.key] < r.end):
            refuse('incomplete')
        if moved_on or end[r.key] > r.end:
            more.append(r)
    return more


def copy():
    env = os.environ
    source = reached(env['FLUI_DB_HOST'], env['FLUI_DB_PORT'], 'source')
    target = reached(env['FLUI_TO_HOST'], env['FLUI_TO_PORT'], 'unreachable')
    left = set(env.get('FLUI_LEFT', '').split())
    has = target.topics()
    wanted = {t: p for t, p in source.topics().items() if t not in left}
    made = {t: p for t, p in wanted.items() if has.get(t) == p}
    without = len(wanted) - len(made)
    aside = {t: 'ARRIVAL' for t, s in settings(source, made, ['message.timestamp.type']).items() if s['message.timestamp.type'][0] == 'LogAppendTime'}
    topics = {t: p for t, p in made.items() if t not in aside}
    groups, shared = positions_of(source, topics)
    (end, behind), first = ends(source, topics), source.offsets(topics, -2)
    told = settings(source, topics, [*LOOSENED, 'cleanup.policy'])
    aside.update(connectors(source, {t: p for t, p in topics.items() if len(p) == 1 and is_compact(told[t])}, first, end))
    for topic in topics:
        try:
            if topic not in aside and unclear(source, {k: at for k, at in first.items() if k[0] == topic}, groups):
                raise Aside('UNCLEAR')
        except Aside as why:
            aside[topic] = str(why)
    topics = {t: p for t, p in topics.items() if t not in aside}
    if wanted and not made:
        refuse('topics')
    for _ in range(30):
        try:
            if any(target.offsets(topics, -1).values()):
                refuse('used')
            break
        except Told:
            time.sleep(1)
    asked = {}
    for places in groups.values():
        for key, (at, _) in places.items():
            asked.setdefault(key, set()).add(at)
    readings = {k: Reading(k, first[k], end[k], asked.get(k, ())) for k in first if k[0] in topics}
    # Not those of the copy: a try that was cut short may have left it without them.
    had = {t: {n: value if given else None for n in LOOSENED for value, given in [told[t].get(n, (None, False))]} for t in told}
    others = {t: {n: v for n, (v, given) in all.items() if given and n not in LOOSENED} for t, all in settings(target, topics).items()}
    give(target, {t: RULES for t in topics})
    writing = Writing(target, aside)
    room, size, quiet, asked_again = int(env['FLUI_MOST_BYTES']), 0, 0, 0
    todo = [r for r in readings.values() if r.at < r.end]
    while todo:
        got = fetched(source, todo, 500)
        quiet = 0 if any(found is None or found[0] for found in got.values()) else quiet + 1
        if quiet == 3:
            quiet, asked_again = 0, asked_again + 1
            todo = unread(source, todo, told)
            if todo and asked_again == 5:
                refuse('incomplete')
            continue
        for r in todo:
            if r.key not in got:
                continue
            if got[r.key] is None:
                r.at = max(source.offsets({r.key[0]: [r.key[1]]}, -2)[r.key], r.at)
                continue
            try:
                for batch, unpacked in r.keep(*got[r.key]):
                    if r.key[0] in aside:
                        break
                    size += len(batch)
                    if size > room:
                        refuse('room')
                    (writing.put_unpacked if unpacked else writing.put)(*r.key, batch, *([unpacked] if unpacked else []))
            except Aside as why:
                aside[r.key[0]] = str(why)
        writing.settle()
        # An answer may be full before the last is reached: those that got nothing go first.
        todo = sorted((r for r in todo if r.at < r.end and r.key[0] not in aside), key=lambda r: bool((got.get(r.key) or [b''])[0]))
    give(target, had)
    anew(target, {t: p for t, p in topics.items() if t in aside}, {t: {**others[t], **{n: v for n, v in had[t].items() if v is not None}} for t in topics})
    topics = {t: p for t, p in topics.items() if t not in aside}
    readings = {k: r for k, r in readings.items() if k[0] in topics}
    now = target.offsets(topics, -1)
    if any(r.made != now[k] for k, r in readings.items()):
        refuse('incomplete')
    placed = 0
    for group, places in groups.items():
        places = {k: (readings[k].found.get(at, readings[k].made), note) for k, (at, note) in places.items() if k in readings}
        if places:
            commit(target, group, places)
            placed += 1
    tell({
        'MESSAGES': sum(r.made for r in readings.values()),
        'BYTES': size,
        'TOPICS': len(topics),
        'GROUPS': placed,
        'WITHOUT': without,
        'SHARED': shared,
        **{why: ' '.join(sorted(t for t in aside if aside[t] == why)) for why in ('ARRIVAL', 'UNCLEAR', 'OLD', 'STRICT', 'CONNECT', 'PACKED', 'UNSEEN')},
        'OPEN': ' '.join('%s:%d' % (t, n) for t, n in sorted(behind.items()) if t in topics),
        'SECONDS': int(time.monotonic() - START),
        'DONE': 'yes',
    })
`;
