/**
 * Enough of snappy and LZ4 to look into what a client packed: the image has
 * neither. What is copied stays packed as it was, so nothing of this is sent on.
 */
export const KAFKA_UNPACK = String.raw`class Room:
    """How much is looked at, and until when. Past the first, what there is by then is all there is."""

    def __init__(self, most, until):
        self.most, self.until, self.out = most, until, bytearray()

    def left(self):
        if time.monotonic() >= self.until:
            raise Aside('TIME')
        return self.most - len(self.out)

    def put(self, data, at, size):
        self.out += data[at:at + min(size, self.most - len(self.out))]

    def again(self, back, size, since):
        """What was there so many bytes ago, which may run into what it makes."""
        if not 0 < back <= len(self.out) - since:
            raise ValueError
        size, at = min(size, self.most - len(self.out)), len(self.out) - back
        piece = self.out[at:at + size]
        self.out += (piece * (size // len(piece) + 1))[:size] if piece else b''


def little(data, at, n, end):
    if at + n > end:
        raise ValueError
    return int.from_bytes(data[at:at + n], 'little')


def snappy_block(data, at, end, room):
    total = shift = 0
    while True:
        b = little(data, at, 1, end)
        at += 1
        total |= (b & 127) << shift
        shift += 7
        if b < 128:
            break
        if shift > 28:
            raise ValueError
    since = len(room.out)
    while at < end:
        if not room.left():
            return
        tag = data[at]
        kind, size = tag & 3, (tag >> 2) + 1
        at += 1
        if kind == 0:
            if size > 60:
                n = size - 60
                size = little(data, at, n, end) + 1
                at += n
            if at + size > end:
                raise ValueError
            room.put(data, at, size)
            at += size
            continue
        n = (1, 2, 4)[kind - 1]
        back = little(data, at, n, end)
        if kind == 1:
            size, back = (tag >> 2 & 7) + 4, tag >> 5 << 8 | back
        at += n
        room.again(back, size, since)
    if len(room.out) < room.most and len(room.out) - since != total:
        raise ValueError


# What the client of Java puts around its blocks. Others send one block and nothing else.
XERIAL = b'\x82SNAPPY\x00'


def snappy(data, room):
    if not data.startswith(XERIAL):
        return snappy_block(data, 0, len(data), room)
    at = 0
    while at < len(data) and room.left():
        if data.startswith(XERIAL, at):
            at += 16
            continue
        size = int.from_bytes(data[at:at + 4], 'big')
        at += 4
        if not size or at + size > len(data):
            raise ValueError
        snappy_block(data, at, at + size, room)
        at += size


def lz4_block(data, at, end, room, since):
    def longer(size, at):
        while size >= 15:
            b = little(data, at, 1, end)
            at += 1
            size += b
            if b < 255:
                break
        return size, at

    while room.left():
        token = little(data, at, 1, end)
        size, at = longer(token >> 4, at + 1)
        if at + size > end:
            raise ValueError
        room.put(data, at, size)
        at += size
        # The last of a block has nothing to say again.
        if at == end:
            return
        back = little(data, at, 2, end)
        size, at = longer(token & 15, at + 2)
        room.again(back, size + 4, since)


def lz4(data, room):
    at, end = 0, len(data)
    while at < end and room.left():
        if little(data, at, 4, end) != 0x184D2204:
            raise ValueError
        flags = little(data, at + 4, 1, end)
        # One that needs a dictionary cannot be read without it.
        if flags >> 6 != 1 or flags & 1:
            raise ValueError
        at += 7 + (8 if flags & 8 else 0)
        frame = len(room.out)
        while True:
            size = little(data, at, 4, end)
            at += 4
            if not size:
                at += 4 if flags & 4 else 0
                break
            if not room.left():
                return
            plain, size = size >> 31, size & 0x7FFFFFFF
            if at + size > end:
                raise ValueError
            if plain:
                room.put(data, at, size)
            else:
                lz4_block(data, at, at + size, room, len(room.out) if flags & 32 else frame)
            at += size + (4 if flags & 16 else 0)


def gzipped(data, room):
    """One after the other, in pieces: what follows the end of one is handed back whole each time."""
    at, one = 0, None
    while at < len(data) or one:
        most = room.left()
        if not most:
            return
        if at == len(data):
            raise ValueError
        one = one or zlib.decompressobj(31)
        piece = data[at:at + 16384]
        room.out += one.decompress(piece, most)
        at += len(piece) - len(one.unused_data) - len(one.unconsumed_tail)
        if one.eof:
            one = None


UNPACK = {0: lambda data, room: room.put(data, 0, len(data)), 1: gzipped, 2: snappy, 3: lz4}


def unpacked(codec, data, most, until):
    """What is in it, or as much as may be looked at. None when it cannot be read."""
    room = Room(most, until)
    # Of one whose messages were all replaced only its place is left.
    if not data:
        return room.out
    try:
        UNPACK[codec](data, room)
    except (KeyError, ValueError, zlib.error):
        return None
    return room.out
`;
