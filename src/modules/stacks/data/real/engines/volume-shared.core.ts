/** Said by both sides of every file alike, so that what was sent and what is there can be compared. */
export const VOLUMES_SHARED = String.raw`import base64, errno, fcntl, hashlib, hmac, json, os, shutil, socket, sqlite3, stat, struct, threading

HERE = '/flui'
BLOCK = 65536
ZERO = bytes(BLOCK)
HEAD = struct.Struct('>QI')
PLACE = struct.Struct('>Q')
KEPT = ('user.', 'system.posix_acl_')


def token():
    with open(HERE + '/token', 'rb') as f:
        return f.read()


def lively(conn):
    """A server that goes without a word is noticed within a minute."""
    conn.setsockopt(socket.SOL_SOCKET, socket.SO_KEEPALIVE, 1)
    conn.setsockopt(socket.IPPROTO_TCP, socket.TCP_KEEPIDLE, 20)
    conn.setsockopt(socket.IPPROTO_TCP, socket.TCP_KEEPINTVL, 5)
    conn.setsockopt(socket.IPPROTO_TCP, socket.TCP_KEEPCNT, 4)
    conn.setsockopt(socket.IPPROTO_TCP, socket.TCP_USER_TIMEOUT, 40000)
    conn.settimeout(None)


def blocks(fd, size):
    """What is written in a file and where: what is empty is left out, as it is on its disk."""
    at, look = 0, True
    while at < size:
        if look:
            try:
                at = max(at, os.lseek(fd, at, os.SEEK_DATA) // BLOCK * BLOCK)
            except OSError as why:
                if why.errno == errno.ENXIO:
                    return
        part = os.pread(fd, min(BLOCK, size - at), at)
        if not part:
            return
        look = part == ZERO[:len(part)]
        if not look:
            yield at, part
        at += len(part)


def looks(kind, st, more):
    """What is in it, whose it is, who may use it and when it was written: the same for each of its names."""
    said = [kind, stat.S_IMODE(st.st_mode) if kind != 'l' else 0, st.st_uid, st.st_gid, st.st_mtime_ns if kind != 'l' else 0, more]
    return hashlib.sha256(json.dumps(said).encode()).digest()


def whole(all):
    """One for all of it, whichever order it was read in."""
    return hashlib.sha256(b''.join(sorted(hashlib.sha256(name + b'\0' + look).digest() for name, look in all))).hexdigest()


def kind_of(st):
    if stat.S_ISDIR(st.st_mode):
        return 'd'
    if stat.S_ISLNK(st.st_mode):
        return 'l'
    return 'f' if stat.S_ISREG(st.st_mode) else None


def opened(root, path, flags=0):
    """
    Only what is on the volume. Who uses it may put a link where a folder was,
    and what this job knows itself lies beyond.
    """
    full = os.path.join(root, path) if path else root
    fd = os.open(full, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | flags)
    if place_of(fd) == full:
        return fd
    os.close(fd)
    raise FileNotFoundError()


def place_of(fd):
    return os.readlink(b'/proc/self/fd/%d' % fd)


GONE = (errno.ENOENT, errno.ENOTDIR, errno.ELOOP, errno.EINVAL, errno.ENXIO)


def under(root):
    """Every file and folder, a folder before what is in it. What goes meanwhile is not there."""
    device = os.lstat(root).st_dev
    waiting = [b'']
    while waiting:
        folder = waiting.pop()
        yield folder
        try:
            fd = opened(root, folder, os.O_DIRECTORY)
        except OSError as why:
            if folder and why.errno in GONE + (None,):
                continue
            raise
        try:
            names = [os.fsencode(name) for name in os.listdir(fd)]
        finally:
            os.close(fd)
        for name in names:
            path = os.path.join(folder, name)
            if path == b'lost+found':
                continue
            try:
                st = os.lstat(os.path.join(root, path))
            except OSError as why:
                if why.errno in GONE:
                    continue
                raise
            if not stat.S_ISDIR(st.st_mode):
                yield path
            elif st.st_dev == device:
                waiting.append(path)


def roots(at):
    return [os.fsencode(at + '/' + name) for name in sorted(os.listdir(at), key=int)]

`;
