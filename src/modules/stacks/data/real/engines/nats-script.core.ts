/**
 * What the job runs. Each stream is read in the form its own server saves it, and
 * put back the same way, which keeps its numbers, its times and its readers.
 */
export const NATS_SCRIPT = String.raw`import json, socket
from base64 import b64decode
from collections import Counter
from secrets import token_hex


class Server:
    """What is sent to it is answered on one name of its own."""

    def __init__(self, host, port):
        self.sock = socket.create_connection((host, int(port)), 10)
        self.sock.settimeout(120)
        self.read = self.sock.makefile('rb', 1 << 20)
        self.read.readline()
        self.box = '_INBOX.flui' + token_hex(12)
        self.asked = 0
        self.put(b'CONNECT ' + json.dumps({'verbose': False, 'pedantic': False, 'headers': True, 'no_responders': True, 'name': 'flui-copy', 'lang': 'python', 'version': '1', 'protocol': 1}).encode())
        self.put(('SUB %s.* 1' % self.box).encode())
        # A snapshot is sent only to who listens to exactly that name.
        self.put(('SUB %s 2' % self.box).encode())

    def put(self, line):
        self.sock.sendall(line + b'\r\n')

    def send(self, subject, body=b'', reply=''):
        self.put(('PUB %s %s %d' % (subject, reply, len(body))).encode() + b'\r\n' + body)

    def next(self):
        """Where it came, where it wants an answer, what it says of itself and what is in it."""
        while True:
            line = self.read.readline()
            if not line:
                raise ConnectionError('closed')
            words = line.split()
            if words[0] == b'PING':
                self.put(b'PONG')
            elif words[0] == b'-ERR':
                raise Told('NATS')
            elif words[0] in (b'MSG', b'HMSG'):
                size = int(words[-1])
                body = self.read.read(size + 2)
                if len(body) != size + 2:
                    raise ConnectionError('closed')
                head = int(words[-2]) if words[0] == b'HMSG' else 0
                extra = words[3:-2] if words[0] == b'HMSG' else words[3:-1]
                return words[1].decode(), extra[0].decode() if extra else '', body[:head], body[head:size]

    def ask(self, api, body=None):
        self.asked += 1
        box = '%s.%d' % (self.box, self.asked)
        self.send('$JS.API.' + api, json.dumps(body).encode() if body else b'', box)
        while True:
            to, _, head, said = self.next()
            if to == box:
                break
        if b' 503' in head:
            refuse('jetstream')
        said = json.loads(said)
        if 'error' in said:
            raise Told('%s %s' % (api.rsplit('.', 1)[0], said['error'].get('err_code')))
        return said

    def add(self, subject, head, body):
        """Whether a stream took it."""
        self.asked += 1
        box = '%s.%d' % (self.box, self.asked)
        if head:
            self.put(('HPUB %s %s %d %d' % (subject, box, len(head), len(head) + len(body))).encode() + b'\r\n' + head + body)
        else:
            self.send(subject, body, box)
        while True:
            to, _, answer, said = self.next()
            if to == box:
                said = {'error': 503} if b' 503' in answer else json.loads(said)
                return 'error' not in said and not said.get('duplicate')

    def message(self, name, which):
        """Reading one leaves nothing there. None when it is gone."""
        try:
            return self.ask('STREAM.MSG.GET.' + name, which)['message']
        except Told as why:
            if str(why).endswith(' 10037'):
                return None
            raise

    def streams(self):
        found = {}
        while True:
            page = self.ask('STREAM.LIST', {'offset': len(found)})
            found.update((s['config']['name'], s) for s in page['streams'] or [])
            if not page['streams'] or len(found) >= page['total']:
                return found


def meets(subject, other):
    """Whether there is a name both stand for."""
    a, b = subject.split('.'), other.split('.')
    for one, two in zip(a, b):
        if '>' in (one, two):
            return True
        if one != two and '*' not in (one, two):
            return False
    return len(a) == len(b)


# What passes under them here because of the copy, on either side. A stream that keeps it would grow.
OWN = (
    '_INBOX.x',
    '_INBOX.x.1',
    '$JS.API.STREAM.>',
    '$JS.SNAPSHOT.>',
    '$JS.EVENT.ADVISORY.API',
    '$JS.EVENT.ADVISORY.STREAM.>',
    '$JS.EVENT.ADVISORY.CONSUMER.CREATED.>',
    '$JS.EVENT.ADVISORY.CONSUMER.DELETED.>',
)


def is_whole(then, now):
    """Whether all that was saved is back. What came after it began may be there too, so that is not counted for it."""
    return now['last_seq'] >= then['last_seq'] and fewer(then, now) <= 0


# As many as fit in the memory of this job, twice.
MOST_GONE = 300000
MOST_NAMES = 100000


def gone(server, name):
    """Where a stream begins and ends, and which between are not there. None when they are too many to say."""
    if server.ask('STREAM.INFO.' + name)['state'].get('num_deleted', 0) > MOST_GONE:
        return None
    state = server.ask('STREAM.INFO.' + name, {'deleted_details': True})['state']
    found = set(state.get('deleted') or [])
    return (state['first_seq'], state['last_seq'], found) if len(found) == state.get('num_deleted', 0) else None


def fewer(then, now):
    return then['messages'] + max(now['last_seq'] - then['last_seq'], 0) - now['messages']


def lost(source, target, name, then):
    """How many of those saved did not come and are still in the original. None when nobody can tell."""
    mine = gone(target, name)
    for wait in (0, 1, 2, 3):
        # Two servers do not take away what is too old at the very same moment.
        time.sleep(wait)
        theirs = mine and gone(source, name)
        if theirs:
            begins, ends, missing = mine
            first, last = max(then['first_seq'], theirs[0]), then['last_seq']
            absent = {n for n in missing if first <= n <= last}
            count = len(absent - theirs[2])
            for since, until in ((first, min(begins - 1, last)), (max(ends + 1, first), last)):
                count += max(until - since + 1, 0) - sum(since <= n <= until for n in theirs[2])
        else:
            here, there = (fewer(then, s.ask('STREAM.INFO.' + name)['state']) for s in (target, source))
            count = max(here - there, 0)
        if not count:
            break
    return count if theirs else count or None


def names(server, name):
    """What its messages are called, or None when that is too much."""
    found, total = set(), 1
    while len(found) < total:
        page = server.ask('STREAM.INFO.' + name, {'subjects_filter': '>', 'offset': len(found)})
        more, total = page['state'].get('subjects'), page.get('total', 0)
        if total > MOST_NAMES:
            return None
        if not more:
            break
        found.update(more)
    return found


MOST_LATE, LATE_SECONDS = 10000, 120
# What a message told the server when it was sent, and would tell it again.
ORDERS = (b'nats-rollup:', b'nats-expected-', b'nats-batch-', b'nats-stream-source:')


def barred(config, subject):
    """Why a message put there by its name would not stay there as it is, and no more than that."""
    if config.get('republish'):
        return 'SENT_ON'
    if any(config.get(k) for k in ('mirror', 'no_ack', 'subject_transform', 'sealed', 'allow_msg_counter')):
        return 'FIXED'
    return None if any(meets(subject, own) for own in config.get('subjects') or []) else 'FIXED'


MOST_BORNE = 3


def bear(left, all):
    """
    A few may be left without, and are counted. With more than one in ten it is not
    a copy, nor with a hundred that are more than one in a hundred, nor with none of
    them there. Where there are only a handful of names, one that is always written
    again is many of them.
    """
    short = sum(left.values())
    if short >= all > 0 or short > MOST_BORNE and short * 10 > all or short >= 100 and short * 100 > all:
        refuse('%s %d' % (max(left, key=left.get).lower(), short))


def headers(message):
    lines = b64decode(message.get('hdrs') or '').split(b'\r\n')
    kept = [line for line in lines[1:] if line and not line.lower().startswith(ORDERS)]
    return b'\r\n'.join([lines[0], *kept, b'', b'']) if kept else b''


def late(source, target, name, config, room):
    """
    A name that keeps few messages loses the old one as the new one comes, and
    the new one may come after its place was saved. Those are added at the end:
    how many, how large, and how many names are left without, by why. Of too many names only how
    many more the original has is known, and not whether that is all.
    """
    there, has = names(source, name), names(target, name)
    if there is None or has is None:
        all, some = (s.ask('STREAM.INFO.' + name)['state'].get('num_subjects', 0) for s in (source, target))
        left = {barred(config, '>') or 'LOST': max(all - some, 0)}
        bear(left, all)
        return 0, 0, {**left, 'UNSURE': name}
    until = time.monotonic() + LATE_SECONDS
    without = sorted(there - has)
    found, added, size = [], 0, 0
    for subject in without[:MOST_LATE]:
        if time.monotonic() > until:
            break
        message = source.message(name, {'last_by_subj': subject})
        found.append((message['seq'], subject) if message else None)
    left = Counter(barred(config, subject) or 'LOST' for subject in without[len(found):])
    bear(left, len(there))
    for seq, subject in sorted(f for f in found if f):
        why = barred(config, subject) or ('LOST' if time.monotonic() >= until else None)
        if not why:
            message = source.message(name, {'seq': seq}) or source.message(name, {'last_by_subj': subject})
            if not message:
                continue
            body = b64decode(message.get('data') or '')
            if size + len(body) > room or not target.add(subject, headers(message), body):
                why = 'LOST'
        if why:
            left[why] += 1
            continue
        added += 1
        size += len(body)
        time.sleep(len(body) / MOST_A_SECOND)
    bear(left, len(there))
    return added, size, left


CHUNK = 128 * 1024
# What a server was just given it keeps in memory for a while, twice over.
MOST_A_SECOND = 5 * 1024 ** 2
ON_THE_WAY = 16


def move(source, target, name, config, before, room):
    box = source.box
    began = source.ask('STREAM.SNAPSHOT.' + name, {'deliver_subject': box, 'chunk_size': CHUNK})
    into = target.ask('STREAM.RESTORE.' + name, {'config': config, 'state': began['state']})['deliver_subject']
    size = waiting = 0
    reply = target.box + '.r'
    while True:
        to, back, head, chunk = source.next()
        if to != box:
            continue
        if head and b'NATS/1.0 204' not in head:
            raise Told('STREAM.SNAPSHOT')
        if not chunk:
            break
        size += len(chunk)
        target.send(into, chunk, reply)
        waiting += 1
        time.sleep(max((before + size) / MOST_A_SECOND - (time.monotonic() - START), 0))
        while waiting >= ON_THE_WAY:
            if b'"error"' in target.next()[3]:
                raise Told('STREAM.RESTORE')
            waiting -= 1
        # It sends more only for what is known to have gone on.
        if back:
            source.send(back)
    target.send(into, b'', reply)
    while True:
        said = target.next()[3]
        if not said:
            continue
        said = json.loads(said)
        if 'error' in said:
            raise Told('STREAM.RESTORE %s' % said['error'].get('err_code'))
        break
    now = target.ask('STREAM.INFO.' + name)['state']
    said = {'BYTES': size, 'LAST': now['last_seq']}
    if not is_whole(began['state'], now):
        missing = lost(source, target, name, began['state'])
        # They go one by one, each at a time of its own.
        if missing and not config.get('allow_msg_ttl'):
            refuse('incomplete')
        if missing or missing is None:
            said['UNSURE'] = name
        if config.get('max_msgs_per_subject', -1) > 0:
            said['LATE'], more, left = late(source, target, name, config, room - size)
            said['BYTES'] += more
            said.update(left)
        now = target.ask('STREAM.INFO.' + name)['state']
    return {**said, 'MESSAGES': now['messages']}


def depth(streams, name, seen=()):
    """
    How many streams it is filled through. The furthest go first: what the first
    ones get meanwhile then reaches the others in the copy, and is not missed.
    """
    config = streams[name]['config']
    others = [s['name'] for s in (config.get('sources') or []) + [config.get('mirror')] if s]
    return max([1 + depth(streams, o, (*seen, name)) for o in others if o in streams and o not in seen], default=0)


def filters(source):
    transforms = source.get('subject_transforms') or []
    return '\f'.join(t['src'] for t in transforms) or source.get('filter_subject') or '>'


def places(target, name, before, last):
    """How far it had read each of the others, as what came along says."""
    sources = before['config']['sources']
    told = before.get('sources') or []
    at = [max([t['seq'] for t in told if (t['name'], filters(t)) == (s['name'], filters(s))], default=0) for s in sources]
    for n in range(before['state']['last_seq'] + 1, last + 1):
        message = target.message(name, {'seq': n})
        if not message:
            continue
        for line in b64decode(message.get('hdrs') or '').split(b'\r\n'):
            if line.startswith(b'Nats-Stream-Source:'):
                stream, seq, read = line.split(b':', 1)[1].decode().strip().split(' ')[:3]
                at = [max(a, int(seq)) if (stream, read) == (s['name'], filters(s)) else a for a, s in zip(at, sources)]
    return at


def reached(host, port, name):
    for _ in range(30):
        try:
            return Server(host, port)
        except OSError:
            time.sleep(2)
    refuse(name)


def copy():
    env = os.environ
    source = reached(env['FLUI_DB_HOST'], env['FLUI_DB_PORT'], 'source')
    target = reached(env['FLUI_TO_HOST'], env['FLUI_TO_PORT'], 'unreachable')
    there, has = source.streams(), target.streams()
    for s in there.values():
        if any(meets(subject, own) for subject in s['config'].get('subjects') or [] for own in OWN):
            refuse('everything')
    room = int(env['FLUI_MOST_BYTES'])
    done = {'MESSAGES': 0, 'BYTES': 0, 'STREAMS': 0, 'WITHOUT': 0, 'MEMORY': 0, 'LATE': 0, 'LOST': 0, 'SENT_ON': 0, 'FIXED': 0}
    filled, unsure = [], []
    for name in sorted(there, key=lambda n: -depth(there, n)):
        s = there[name]
        if name not in has:
            done['WITHOUT'] += 1
            continue
        if s['config']['storage'] != 'file':
            done['MEMORY'] += 1
            continue
        if has[name]['state']['messages']:
            refuse('used')
        room -= s['state']['bytes']
        if room < 0:
            refuse('room')
        target.ask('STREAM.DELETE.' + name)
        config = has[name]['config']
        before = source.ask('STREAM.INFO.' + name) if config.get('sources') else None
        alone = {k: v for k, v in config.items() if k != 'sources'}
        said = move(source, target, name, alone, done['BYTES'], room + s['state']['bytes'])
        last = said.pop('LAST')
        if before:
            filled.append((config, places(target, name, before, last)))
        unsure += [said.pop('UNSURE')] if 'UNSURE' in said else []
        for what, n in said.items():
            done[what] += n
        done['STREAMS'] += 1
    # One that is put back takes the others for new, and would read them again from the start.
    for config, at in filled:
        sources = [{**s, 'opt_start_seq': n + 1} if n else s for s, n in zip(config['sources'], at)]
        target.ask('STREAM.UPDATE.' + config['name'], {**config, 'sources': sources})
    done.update(UNSURE=' '.join(unsure), SECONDS=int(time.monotonic() - START), DONE='yes')
    tell(done)
`;
