/** How the job speaks with a Kafka, and what it answers. */
export const KAFKA_PROTOCOL = String.raw`import socket, struct, zlib
from bisect import bisect_left


class Aside(Exception):
    """Why one topic is left without its messages, and the others are not."""


def text(s):
    if s is None:
        return struct.pack('>h', -1)
    b = s.encode()
    return struct.pack('>h', len(b)) + b


def many(all, one):
    return struct.pack('>i', len(all)) + b''.join(one(x) for x in all)


class Answer:
    def __init__(self, data):
        self.data, self.at = data, 0

    def num(self, kind):
        v = struct.unpack_from('>' + kind, self.data, self.at)[0]
        self.at += struct.calcsize('>' + kind)
        return v

    def bytes(self, n):
        if n < 0:
            return None
        self.at += n
        return self.data[self.at - n:self.at]

    def text(self):
        b = self.bytes(self.num('h'))
        return None if b is None else b.decode()

    def many(self, one):
        return [one() for _ in range(max(self.num('i'), 0))]


class Broker:
    def __init__(self, host, port):
        self.sock = socket.create_connection((host, int(port)), 10)
        self.sock.settimeout(120)
        self.sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        self.sent = 0

    def send(self, api, version, *body):
        self.sent += 1
        head = struct.pack('>hhi', api, version, self.sent) + text('flui-copy')
        size = len(head) + sum(len(b) for b in body)
        self.sock.sendall(struct.pack('>i', size) + head + b''.join(body))

    def take(self, n):
        got = bytearray(n)
        view, at = memoryview(got), 0
        while at < n:
            more = self.sock.recv_into(view[at:])
            if not more:
                raise ConnectionError('closed')
            at += more
        return bytes(got)

    def answer(self):
        data = Answer(self.take(struct.unpack('>i', self.take(4))[0]))
        data.num('i')
        return data

    def ask(self, *request):
        self.send(*request)
        return self.answer()

    def topics(self):
        a = self.ask(3, 1, struct.pack('>i', -1))
        servers = a.many(lambda: (a.num('i'), a.text(), a.num('i'), a.text()))
        if len(servers) != 1:
            refuse('cluster')
        a.num('i')

        def topic():
            a.num('h')
            name = a.text()
            own = a.num('b')
            parts = a.many(lambda: (a.num('h'), a.num('i'), a.num('i'), a.many(lambda: a.num('i')), a.many(lambda: a.num('i'))))
            return name, own, sorted(p[1] for p in parts)

        return {name: parts for name, own, parts in a.many(topic) if not own}

    def offsets(self, topics, when, committed=True):
        if not topics:
            return {}
        a = self.ask(2, 2, struct.pack('>ib', -1, committed), many(list(topics.items()), lambda t: text(t[0]) + many(t[1], lambda p: struct.pack('>iq', p, when))))
        a.num('i')
        found = {}

        def topic():
            name = a.text()

            def part():
                p, error = a.num('i'), a.num('h')
                a.num('q')
                at = a.num('q')
                if error:
                    raise Told('ListOffsets %d' % error)
                found[name, p] = at

            a.many(part)

        a.many(topic)
        return found`;
