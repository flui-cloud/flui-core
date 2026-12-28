/** Batches of messages as they are kept, made anew without being read again. */
export const KAFKA_BATCHES = String.raw`# A header changes and what follows it does not, so its checksum is worked out
# from the one it has and nothing else is read again.
POLY = 0x82F63B78
TABLE = []
for n in range(256):
    for _ in range(8):
        n = (n >> 1) ^ (POLY if n & 1 else 0)
    TABLE.append(n)


def checksum(data):
    c = 0xFFFFFFFF
    for b in data:
        c = TABLE[(c ^ b) & 255] ^ (c >> 8)
    return c ^ 0xFFFFFFFF


def times(a, b):
    p, m = 0, 1 << 31
    while m:
        if a & m:
            p ^= b
        b = (b >> 1) ^ (POLY if b & 1 else 0)
        m >>= 1
    return p


SQUARES = [1 << 30]
while len(SQUARES) < 40:
    SQUARES.append(times(SQUARES[-1], SQUARES[-1]))


def moved(c, length):
    n, k = length, 3
    while n:
        if n & 1:
            c = times(SQUARES[k], c)
        n >>= 1
        k += 1
    return c


def number(data, at):
    v = shift = 0
    while True:
        b = data[at]
        at += 1
        v |= (b & 127) << shift
        if b < 128:
            return (v >> 1) ^ -(v & 1), at
        shift += 7
        if shift > 63:
            raise ValueError


def written(v):
    v = (v << 1) ^ (v >> 63)
    out = bytearray()
    while v > 127:
        out.append(v & 127 | 128)
        v >>= 7
    out.append(v)
    return bytes(out)


def renumbered(records, count, since):
    """Those from since on, one after the other, and the numbers they had."""
    out, had, at = [], [], 0
    for _ in range(count):
        size, at = number(records, at)
        end = at + size
        _, time_at = number(records, at + 1)
        was, rest = number(records, time_at)
        if was >= since:
            body = records[at:time_at] + written(len(had)) + records[rest:end]
            out += [written(len(body)), body]
            had.append(was)
        at = end
    return b''.join(out), had


CODEC, CONTROL = 7, 32
HEAD = struct.Struct('>hiqqqhii')


def as_new(batch, since):
    """
    The same messages, sent by nobody in particular and in no transaction, and
    the numbers they had when some are gone: then they are numbered again. A
    server has to do that for those that are packed, and there are no numbers.
    """
    old = batch[21:61]
    kind, last, first_time, last_time, _, _, _, count = HEAD.unpack(old)
    records, had = batch[61:], None
    if kind & CODEC == 0 and (last + 1 != count or since > 0):
        records, had = renumbered(records, count, since)
        count = len(had)
        head = HEAD.pack(0, count - 1, first_time, last_time, -1, -1, -1, count)
        crc = checksum(head + records)
    else:
        head = HEAD.pack(kind & CODEC, count - 1, first_time, last_time, -1, -1, -1, count)
        was = struct.unpack_from('>I', batch, 17)[0]
        crc = was ^ moved(checksum(old) ^ checksum(head), len(records))
    return struct.pack('>qiibI', 0, 49 + len(records), -1, 2, crc) + head + records, count, had


def batches(records):
    at = 0
    while at + 61 <= len(records):
        base, size = struct.unpack_from('>qi', records, at)
        if at + 12 + size > len(records):
            return
        if records[at + 16] != 2:
            raise Aside('OLD')
        yield base, records[at:at + 12 + size]
        at += 12 + size`;
