/** Said by both sides of every file alike, so that what was sent and what is there can be compared. */
const SHARED = String.raw`import base64, errno, fcntl, hashlib, hmac, json, os, shutil, socket, sqlite3, stat, struct, threading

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

/**
 * Reads the volumes of an application that goes on using them, and sends what
 * is on them. The names of files stay between the two jobs: only how many
 * there are is ever printed.
 */
export const SEND_VOLUMES = String.raw`${SHARED}
MAGIC = b'SQLite format 3\x00'
BESIDE = (b'-wal', b'-shm', b'-journal')
STAGE = '/tmp/stage'
# How much of a database is read before whoever writes in it has a turn, and how often that may begin anew.
PIECE = 2 << 20
RESTARTS = 20
# Read whole, a bigger value would not fit in the memory there is.
LONGEST = 64 << 20
# What an application adds to SQLite by itself, without which some of a database cannot be checked.
ITS_OWN = ('no such collation', 'no such function', 'no such module', 'unknown tokenizer', 'unknown function')
ROUNDS = 3
# What undoes a commit is written before the database is, by as long as that commit takes.
COMMIT = 60 * 10 ** 9
# With this, what changed is read a second time, once whoever writes there was stopped.
TWICE = os.environ.get('FLUI_TWICE') == 'yes'
AGAIN = '/tmp/again'
WAITS = 2400
# A page that is already changed in memory changes again without a word, until it is on its disk.
SETTLED = 120 * 10 ** 9


class Finder:
    """Whether what goes by names the original or has one of its passwords in it."""

    def __init__(self):
        with open(HERE + '/needles') as f:
            known = json.load(f)
        self.settled = {name.encode() for name in known['settled']}
        self.needles = {
            what: [base64.b64decode(n) for n in known[what]]
            for what in ('ADDRESSES', 'PASSWORDS')
        }
        longest = max((len(n) for all in self.needles.values() for n in all), default=1)
        self.kept = longest - 1
        self.found = {what: set() for what in self.needles}
        self.named = {what: set() for what in self.needles}
        self.begin(None)

    def told(self):
        return {what: len(self.found[what] | self.named[what]) for what in self.needles}

    def about(self, path, *known):
        """What it is called, where it leads and what is written on it, beside what is in it."""
        text = b'\0'.join(known)
        for what, needles in self.needles.items():
            if any(n in text for n in needles):
                self.named[what].add(path)
            else:
                self.named[what].discard(path)

    def begin(self, path):
        self.path, self.tail, self.end = path, b'', 0
        self.over = path is None or path[1] in self.settled
        for all in self.found.values():
            all.discard(path)

    def see(self, at, part):
        if self.over:
            return
        text = (self.tail if at == self.end else b'') + part
        for what, needles in self.needles.items():
            if any(n in text for n in needles):
                self.found[what].add(self.path)
        self.end = at + len(part)
        self.tail = text[-self.kept:] if self.kept else b''

    def values(self, made):
        """What is in a database as it is read there: in its file one value may lie in several places. Whether all of it was."""
        if self.over:
            return True
        db = sqlite3.connect(made)
        try:
            db.setlimit(sqlite3.SQLITE_LIMIT_LENGTH, LONGEST)
            db.text_factory = bytes
            tables = db.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND sql NOT LIKE 'create virtual%'").fetchall()
            for (name,) in [(b'sqlite_master',)] + tables:
                some, size = [], 0
                for row in db.execute('SELECT * FROM "%s"' % name.decode().replace('"', '""')):
                    for value in row:
                        if isinstance(value, int):
                            value = str(value).encode()
                        if not isinstance(value, bytes):
                            continue
                        if len(value) > BLOCK:
                            self.alone(value)
                            continue
                        some.append(value)
                        size += len(value)
                    # One at a time, short ones take many times as long.
                    if size + len(some) > BLOCK:
                        self.alone(b'\0'.join(some))
                        some, size = [], 0
                self.alone(b'\0'.join(some))
            return True
        except (sqlite3.Error, UnicodeDecodeError, MemoryError):
            return False
        finally:
            db.close()

    def forget(self, path):
        for all in (*self.found.values(), *self.named.values()):
            all.discard(path)

    def alone(self, text):
        self.tail = b''
        self.see(0, text)


class Sender:
    def __init__(self, conn):
        self.conn = conn
        self.out = conn.makefile('wb', 1 << 20)
        self.answers = conn.makefile('rb')
        self.finder = Finder()
        self.sent = {}
        self.first = {}
        self.inodes = {}
        self.names = {}
        self.folders = set()
        self.databases = set()
        self.damaged = set()
        self.unverified = set()
        self.unsearched = set()
        self.unsure = []
        # Changed while they were read, and gone before they could be read again.
        self.cut = set()
        # What is not a file of its own: what SQLite keeps beside a database, and what is neither file nor folder.
        self.left = set()
        # Databases with more than one name, when it cannot be told which of them they are used by.
        self.several = set()
        # What SQLite keeps beside a database that is damaged, sent as it is.
        self.beside = set()
        # Every name a file has on the volumes, for those with more than one.
        self.alike = {}
        # The name each database was last seen open by.
        self.held = {}
        # How many attributes of each could not be read, or would not be kept.
        self.lost = {}
        self.since = 0
        self.last = not TWICE
        self.marks = {}

    def line(self, what):
        self.out.write(json.dumps(what).encode() + b'\n')

    def gone(self, key):
        self.line({'r': int(os.path.basename(key[0])), 'p': base64.b64encode(key[1]).decode(), 'k': 'gone'})

    def answer(self):
        self.out.flush()
        said = self.answers.readline()
        if not said:
            raise ConnectionError()
        return json.loads(said)

    def stopped(self):
        """The other side says why it stops before it does."""
        self.conn.setblocking(False)
        try:
            early = self.conn.recv(1, socket.MSG_PEEK)
        except BlockingIOError:
            return
        finally:
            self.conn.settimeout(None)
        refuse(json.loads(self.answers.readline())['no'] if early else 'gone')

    def head(self, root, path, kind, st, more=None):
        full = os.path.join(root, path)
        attributes, lost = [], 0
        about = [os.path.basename(path)]
        if kind == 'l':
            about.append(more)
        try:
            for name in os.listxattr(full, follow_symlinks=False):
                if name.startswith(KEPT):
                    value = os.getxattr(full, name, follow_symlinks=False)
                    attributes.append([name, base64.b64encode(value).decode()])
                    about += [name.encode(), value]
                elif not name.startswith('security.selinux'):
                    lost += 1
        except OSError as why:
            if why.errno not in GONE + (errno.ENOTSUP,):
                lost += 1
        self.lost[(root, path)] = lost
        self.finder.about((root, path), *about)
        self.line({
            'r': int(os.path.basename(root)), 'p': base64.b64encode(path).decode(), 'k': kind,
            'm': stat.S_IMODE(st.st_mode), 'u': st.st_uid, 'g': st.st_gid, 't': st.st_mtime_ns,
            'x': attributes, 'l': base64.b64encode(more).decode() if more is not None else None,
        })

    def one(self, root, path, beside=False):
        full, key = os.path.join(root, path), (root, path)
        try:
            st = os.lstat(full)
            kind = kind_of(st)
            if kind == 'f':
                fd = opened(root, path)
            elif kind == 'l':
                target = os.readlink(full)
        except OSError as why:
            if why.errno in GONE + (None,):
                return
            raise
        if path and (root, os.path.dirname(path)) not in self.folders:
            # Where it is was no folder when its turn came: there, it would be written through whatever that was.
            if kind == 'f':
                os.close(fd)
            if beside:
                self.beside.add(key)
            self.unsure.append(key)
            return
        self.folders.discard(key)
        if TWICE and kind:
            self.marks[key] = self.mark(st)
        if kind in ('d', 'l'):
            # It may have been a file until now, and one with other names.
            names = self.forget(key)
            self.finder.forget(key)
            if kind == 'd':
                self.folders.add(key)
                self.head(root, path, 'd', st)
                self.sent[key] = looks('d', st, None)
            else:
                self.head(root, path, 'l', st, target)
                self.sent[key] = looks('l', st, base64.b64encode(target).decode())
            for name in reversed(names):
                self.one(*name)
        elif kind is None:
            self.left.add(key)
        else:
            try:
                self.file(root, path, key, fd, beside)
            finally:
                os.close(fd)

    def file(self, root, path, key, fd, beside):
        before = os.fstat(fd)
        if kind_of(before) != 'f':
            return
        if beside:
            self.beside.add(key)
        if key not in self.beside and self.is_beside(root, path):
            self.left.add(key)
            return
        inode = (before.st_dev, before.st_ino)
        was_sent = key in self.sent
        names = self.forget(key)
        first = self.first.get(inode) if before.st_nlink > 1 else None
        # Its number may have gone to another file since.
        if first and self.is_same(first, inode):
            self.head(root, path, 'h', before, first[1])
            self.names.setdefault(first, set()).add(key)
            self.sent[key] = first
            return
        self.first[inode] = key
        self.inodes[key] = inode
        read, size = fd, before.st_size
        if os.pread(fd, len(MAGIC), 0) == MAGIC:
            used = self.used_as(key, before)
            if TWICE:
                self.marks[key] += self.logs(key, before)
            made = self.snapshot(key, used, before.st_size, inode)
            if made is False:
                # Its turn comes once nobody writes there, or what is called so now is read instead.
                self.forget(key)
                self.finder.forget(key)
                if was_sent:
                    self.gone(key)
                if self.last:
                    self.unsure.append(key)
                    self.cut.add(key)
                for name in reversed(names):
                    self.one(*name)
                return
            if made:
                self.databases.add(key)
                self.leave_beside(key, inode, before)
                read = os.open(made, os.O_RDONLY)
                size = os.fstat(read).st_size
            else:
                self.damaged.add(key)
        self.head(root, path, 'f', before)
        self.finder.begin(key)
        if key in self.damaged and not self.finder.over:
            self.unsearched.add(key)
        digest = hashlib.sha256()
        end = 0
        for at, part in blocks(read, size):
            self.out.write(HEAD.pack(at, len(part)))
            self.out.write(part)
            digest.update(PLACE.pack(at) + part)
            self.finder.see(at, part)
            end = at + len(part)
            self.since += len(part)
            if self.since > 1 << 24:
                self.since = 0
                self.stopped()
        if read != fd:
            os.close(read)
            if not self.finder.values(made):
                self.unsearched.add(key)
            shutil.rmtree(STAGE)
        else:
            after = os.fstat(fd)
            size = max(min(size, after.st_size), end)
            if (after.st_size, after.st_mtime_ns, after.st_ctime_ns) != (before.st_size, before.st_mtime_ns, before.st_ctime_ns):
                self.unsure.append(key)
        self.out.write(HEAD.pack(0, 0))
        self.line({'s': size})
        self.sent[key] = looks('f', before, [size, digest.hexdigest()])
        self.cut.discard(key)
        if key in self.damaged:
            self.leave_beside(key, inode, before, gone=True)
            for end in BESIDE:
                self.one(used[0], used[1] + end, beside=True)
        for name in reversed(names):
            self.one(*name)

    def forget(self, key):
        """
        It is sent again, as a file of its own. The names it had there keep
        what they were given until each is sent again too.
        """
        inode = self.inodes.pop(key, None)
        if self.first.get(inode) == key:
            del self.first[inode]
        was = self.sent.pop(key, None)
        if isinstance(was, tuple):
            self.names[was].discard(key)
        for known in (self.databases, self.damaged, self.unverified, self.unsearched, self.several):
            known.discard(key)
        names = sorted(self.names.pop(key, ()))
        for name in names:
            self.sent[name] = was if name == names[0] else names[0]
        if names[1:]:
            self.names[names[0]] = set(names[1:])
        return names

    def leave_beside(self, key, inode, st, gone=False):
        """
        What was sent of a log while a database could not yet be read by itself
        would be written over what is sent now, and undo it: nothing is left in it.
        """
        for known in {key, *self.alike.get(inode, ())}:
            for end in BESIDE:
                name = (known[0], known[1] + end)
                if gone and os.path.lexists(os.path.join(*name)):
                    continue
                self.beside.discard(name)
                if name not in self.sent:
                    continue
                others = self.forget(name)
                self.finder.begin(name)
                self.head(*name, 'f', st)
                self.out.write(HEAD.pack(0, 0))
                self.line({'s': 0})
                self.sent[name] = looks('f', st, [0, hashlib.sha256().hexdigest()])
                for other in reversed(others):
                    self.one(*other)

    def is_same(self, key, inode):
        try:
            fd = opened(*key)
        except OSError:
            return False
        try:
            st = os.fstat(fd)
            return (st.st_dev, st.st_ino) == inode
        finally:
            os.close(fd)

    def used_as(self, key, st):
        """
        What SQLite still has to write in a database lies beside the name it was
        opened by, so of several that is the one to read it by. What lies beside
        another may be left from before, and would undo what was written since.
        """
        if st.st_nlink == 1:
            return key
        inode = (st.st_dev, st.st_ino)
        names = [name for name in self.alike.get(inode, ()) if name == key or self.is_same(name, inode)]
        names = list(dict.fromkeys([key] + names))
        held = {name: is_held(os.path.join(*name) + b'-shm') for name in names}
        held = {name: by for name, by in held.items() if by}
        if held:
            if len(set(held.values())) > 1:
                self.several.add(key)
            self.held[inode] = next(iter(held))
            return self.held[inode]
        full, bare = [], []
        for name in names:
            written = []
            for end, before in ((b'-wal', 0), (b'-journal', COMMIT)):
                try:
                    there = os.lstat(os.path.join(*name) + end)
                    written.append((there.st_mtime_ns + before, there.st_mtime_ns) if there.st_size else (0, 0))
                except OSError:
                    pass
            if any(at for at, _ in written):
                full.append((max(written), name))
            else:
                bare.append((len(written), name))
        full.sort()
        # Whoever had it open was stopped since, and what they left lies where they had it.
        last = self.held.get(inode)
        if last in names and (not full or last in [name for _, name in full]):
            # Opened by another since, or a copy of an old log lies there.
            if full and full[-1][1] != last:
                self.several.add(key)
            return last
        until, at = full[-1][0] if full else (0, 0)
        if len(full) > 1 or full and bare and at < st.st_mtime_ns or len(names) < st.st_nlink:
            self.several.add(key)
        if full and not (bare and until < st.st_mtime_ns):
            return full[-1][1]
        # The one it is open by has them there, though empty.
        return max(bare, key=lambda found: found[0])[1]

    def is_beside(self, root, path):
        for end in BESIDE:
            if path.endswith(end):
                of = (root, path[:-len(end)])
                known = self.sent.get(of)
                if (known if isinstance(known, tuple) else of) in self.databases:
                    return True
                try:
                    fd = opened(*of)
                except OSError:
                    return False
                try:
                    return os.pread(fd, len(MAGIC), 0) == MAGIC
                except OSError:
                    return False
                finally:
                    os.close(fd)
        return False

    def snapshot(self, key, at, size, inode):
        """
        A database as it was at one moment, in one file of its own that was
        checked. Nothing for one that is damaged where it is and lies still:
        that is a file like any other. False for one that cannot be read now.
        """
        path = os.path.join(*at)
        restarts = [0]
        if not all(is_plain(path + end) for end in BESIDE):
            return None
        for _ in range(5):
            shutil.rmtree(STAGE, ignore_errors=True)
            os.mkdir(STAGE, 0o700)
            room = os.statvfs(STAGE)
            if (room.f_bavail - room.f_blocks // 10) * room.f_frsize < size + (64 << 20):
                refuse('disk')
            try:
                made = online(path, restarts) or at_rest(path)
            except Busy:
                break
            sound = is_sound(made) if made else False
            if sound is None:
                self.unverified.add(key)
            if sound or sound is None:
                return made
            if made and at_rest(path):
                shutil.rmtree(STAGE)
                return None
            if not self.is_same(at, inode):
                break
            time.sleep(3)
        if not self.last or not self.is_same(at, inode):
            shutil.rmtree(STAGE, ignore_errors=True)
            return False
        refuse('moved' if TWICE else 'busy')

    def mark(self, st):
        """What of it is another once it changed, and whether that can be told from when it was read."""
        said = (st.st_dev, st.st_ino, st.st_mode, st.st_uid, st.st_gid, st.st_nlink, st.st_size, st.st_mtime_ns, st.st_ctime_ns)
        return [(said, abs(time.time_ns() - st.st_ctime_ns) > SETTLED)]

    def logs(self, key, st):
        """The same of what a database has not written in its own file yet, whichever of its names that lies beside."""
        found = []
        for name in sorted({key, *self.alike.get((st.st_dev, st.st_ino), ())}):
            for end in (b'-wal', b'-journal'):
                try:
                    found += self.mark(os.lstat(os.path.join(*name) + end))
                except OSError as why:
                    if why.errno not in GONE:
                        raise
                    found.append((None, True))
        return found

    def is_as(self, key, known):
        try:
            st = os.lstat(os.path.join(*key))
        except OSError as why:
            if why.errno in GONE:
                return False
            raise
        now = self.mark(st)
        if len(known) > 1:
            now += self.logs(key, st)
        return [said for said, _ in now] == [said for said, _ in known]

    def listed(self, volumes):
        there, self.alike = set(), {}
        for root in volumes:
            for path in under(root):
                there.add((root, path))
                noted(self.alike, root, path)
        return there

    def missed(self, volumes, before=None):
        """What is there and was not when its folder was read, as whatever is called something else since. Only what was written before, if that is said."""
        found = []
        for key in self.listed(volumes) - self.sent.keys() - self.left:
            try:
                st = os.lstat(os.path.join(*key))
            except OSError as why:
                if why.errno in GONE:
                    continue
                raise
            if before is None or kind_of(st) != 'd' and st.st_mtime_ns < before:
                found.append(key)
        return sorted(found)

    def wait(self):
        self.out.flush()
        tell({'FIRST': 'yes'})
        until = time.monotonic() + WAITS
        while not os.path.exists(AGAIN):
            if time.monotonic() > until:
                refuse('waited')
            self.stopped()
            time.sleep(1)

    def again(self, volumes):
        """
        What changed since it was read, with nothing writing any more. A file
        that changed is made anew there, with every other name it has: any of
        them would otherwise be written through the old one.
        """
        self.last = True
        there = self.listed(volumes)
        # One that is damaged goes with what lies beside it, whichever of them changed.
        changed = there & {*self.unsure, *self.damaged}
        # One that was sent before its database was known as one would undo what that has now.
        changed.update(key for key in there if key[1].endswith(BESIDE))
        for key in there:
            known = self.marks.get(key)
            if key not in self.sent or not known or not all(told for _, told in known) or not self.is_as(key, known):
                changed.add(key)
        for names in self.alike.values():
            if not changed.isdisjoint(names):
                changed.update(names)
        for root, path in list(changed):
            changed.update({(root, path + end) for end in BESIDE} & there)
        for key in sorted(set(self.sent) & (changed | (set(self.sent) - there)), reverse=True):
            root, path = key
            if key not in self.folders or not is_folder(os.path.join(root, path)):
                self.gone(key)
            self.forget(key)
            self.folders.discard(key)
            self.finder.forget(key)
            self.lost.pop(key, None)
        same = there - changed
        self.marks = {key: known for key, known in self.marks.items() if key in same}
        self.beside &= same
        self.unsure = []
        # A folder first: what lies beside a damaged database goes with it, wherever that is.
        for key in sorted(changed, key=lambda known: (not is_folder(os.path.join(*known)), known)):
            if key not in self.sent:
                self.one(*key)
        if self.unsure or there != {(root, path) for root in volumes for path in under(root)}:
            refuse('moved')
        if not all(self.is_as(key, known) for key, known in self.marks.items()):
            refuse('moved')
        tell({'TAKEN': 'yes'})


def noted(alike, root, path):
    """What is there, with its name kept beside the others it has."""
    try:
        st = os.lstat(os.path.join(root, path))
    except OSError as why:
        if why.errno in GONE:
            return None
        raise
    if kind_of(st) == 'f' and st.st_nlink > 1:
        alike.setdefault((st.st_dev, st.st_ino), []).append((root, path))
    return st


def is_folder(full):
    try:
        return stat.S_ISDIR(os.lstat(full).st_mode)
    except OSError as why:
        if why.errno in GONE:
            return False
        raise


class Busy(Exception):
    """Whoever writes there leaves no time to read it whole."""


def is_held(path):
    """Which file somebody keeps a lock in, as whoever has the database beside it open does. Two names may be one file."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        return None
    try:
        asked = struct.pack('hhqqi4x', fcntl.F_WRLCK, os.SEEK_SET, 128, 1, 0)
        if struct.unpack('hhqqi4x', fcntl.fcntl(fd, fcntl.F_GETLK, asked))[0] == fcntl.F_UNLCK:
            return None
        st = os.fstat(fd)
        return st.st_dev, st.st_ino
    except OSError:
        return None
    finally:
        os.close(fd)


def is_plain(path):
    try:
        return stat.S_ISREG(os.lstat(path).st_mode)
    except OSError as why:
        if why.errno in GONE:
            return True
        raise


def online(path, restarts):
    """
    By SQLite itself. Nothing when it has to write there first. Without a log
    beside it nobody writes in a database while it is read, so it is read a
    little at a time. It begins anew when something was written in between.
    """
    made = STAGE + '/made'
    seen = {'left': None, 'at': time.monotonic(), 'moved': time.monotonic()}

    def between(status, left, _):
        now = time.monotonic()
        if status == 0:
            # It read a piece, and there is as much left as before.
            if seen['left'] is not None and left >= seen['left']:
                restarts[0] += 1
            seen['moved'] = now
        if restarts[0] > RESTARTS or now - seen['moved'] > 60:
            raise Busy()
        time.sleep(min(max(now - seen['at'], 0.02), 1))
        seen.update(left=left, at=time.monotonic())

    try:
        there = sqlite3.connect(b'file:' + quoted(path) + b'?mode=ro', uri=True, timeout=60)
        try:
            to = sqlite3.connect(made)
            try:
                if there.execute('PRAGMA journal_mode').fetchone()[0] == 'wal':
                    there.backup(to)
                else:
                    page = there.execute('PRAGMA page_size').fetchone()[0]
                    there.backup(to, pages=max(PIECE // page, 1), progress=between, sleep=0.05)
            finally:
                to.close()
        finally:
            there.close()
        return made
    except sqlite3.Error:
        clean()
        return None


def at_rest(path):
    """
    One nobody has open has no memory of its own beside it, and SQLite cannot
    make that on a volume it only reads. It is taken as it lies there, with what
    it still had to do, and only when nothing of it moved meanwhile.
    """
    made = STAGE + '/made'

    def seen():
        found = []
        for end in (b'',) + BESIDE:
            try:
                st = os.stat(path + end)
                found.append((end, st.st_ino, st.st_size, st.st_mtime_ns, st.st_ctime_ns))
            except OSError as why:
                if why.errno not in GONE:
                    raise
        return found

    clean()
    before = seen()
    # What lies beside one that is gone makes an empty one. A change in the same tick of the clock as the last could not be told.
    if not before or before[0][0] or any(time.time_ns() - f[4] < 2 * 10 ** 9 for f in before):
        return None
    try:
        for end, *_ in before:
            if end != b'-shm':
                shutil.copyfile(path + end, os.fsencode(made) + end)
    except OSError as why:
        if why.errno not in GONE:
            raise
        clean()
        return None
    if seen() != before:
        clean()
        return None
    return made


def clean():
    for name in os.listdir(STAGE):
        os.remove(os.path.join(STAGE, name))


def quoted(path):
    return b''.join(bytes([c]) if chr(c).isalnum() and c < 128 or c in b'/._-' else b'%%%02X' % c for c in path)


def is_sound(made):
    """Ends what it had begun, and reads every page of it. Nothing when only the application can tell."""
    db = sqlite3.connect(made, timeout=60)
    try:
        db.execute('PRAGMA wal_checkpoint(TRUNCATE)')
        found = db.execute('PRAGMA integrity_check(1)').fetchall()
        if found == [('ok',)]:
            return True
        why = str(found)
    except sqlite3.DatabaseError as error:
        why = str(error)
    finally:
        db.close()
    return None if any(own in why for own in ITS_OWN) else False


def reached():
    until = time.monotonic() + 300
    while time.monotonic() < until:
        try:
            return socket.create_connection((os.environ['FLUI_TO_HOST'], int(os.environ['FLUI_TO_PORT'])), 5)
        except OSError:
            time.sleep(2)
    refuse('unreachable')


def copy():
    all = roots('/from')
    begun_at = time.time_ns()
    fills = []
    alike = {}
    for root in all:
        taken = 0
        for path in under(root):
            st = noted(alike, root, path)
            if st:
                taken += min(st.st_blocks * 512, st.st_size + BLOCK)
        fills.append(taken)
    conn = reached()
    lively(conn)
    sender = Sender(conn)
    sender.alike = alike
    try:
        sender.out.write(token() + b'\n')
        sender.line({'fills': fills})
        begun = sender.answer()
        if 'no' in begun:
            refuse(begun['no'])
        for root in all:
            for path in under(root):
                if (root, path) not in sender.sent:
                    sender.one(root, path)
        if TWICE:
            sender.wait()
            sender.again(all)
        for _ in range(ROUNDS):
            missed = [] if TWICE else sender.missed(all)
            for key in missed:
                if key not in sender.sent:
                    sender.one(*key)
            again, sender.unsure = sender.unsure, []
            if not again and not missed:
                break
            time.sleep(1)
            for key in again:
                sender.one(*key)
                if key in sender.sent and not os.path.lexists(os.path.join(*key)):
                    sender.cut.add(key)
        if not TWICE:
            sender.cut.update(sender.missed(all, begun_at))
        sender.line({'end': True})
        ended = sender.answer()
    except (BrokenPipeError, ConnectionResetError):
        said = sender.answers.readline()
        refuse(json.loads(said)['no'] if said else 'gone')
    if 'no' in ended:
        refuse(ended['no'])
    def looked(key):
        look = sender.sent[key]
        return looked(look) if isinstance(look, tuple) else look

    prints = [(os.path.basename(root) + b'/' + path, looked((root, path))) for root, path in sender.sent]
    if ended['sum'] != whole(prints) or ended['links'] != sum(isinstance(look, tuple) for look in sender.sent.values()):
        refuse('lost')
    tell({
        'FILES': ended['files'],
        'BYTES': ended['bytes'],
        'SQLITE': len(sender.databases),
        'DAMAGED': len(sender.damaged),
        'CHANGED': len(sender.cut.union(sender.unsure)),
        **sender.finder.told(),
        'SEVERAL': len(sender.several),
        'UNVERIFIED': len(sender.unverified),
        'UNSEARCHED': len(sender.unsearched),
        'ATTRIBUTES': sum(sender.lost.values()) + ended['lost'],
        'SUM': ended['sum'],
        'DONE': 'yes',
    })
`;

/** Writes what one job sends on the volumes of the copy, and reads it once more from their disk. */
export const RECEIVE_VOLUMES = String.raw`${SHARED}
PORT = int(os.environ['FLUI_TO_PORT'])
PART = b'.flui-' + os.urandom(8).hex().encode()


def taken_from(server):
    """Only the one job that knows the word for it, however many others ask and however slowly."""
    known = token() + b'\n'
    taken = []

    def asked(conn):
        until = time.monotonic() + 10
        got = b''
        try:
            while len(got) < len(known) and time.monotonic() < until:
                conn.settimeout(max(until - time.monotonic(), 0.01))
                part = conn.recv(len(known) - len(got))
                if not part:
                    break
                got += part
        except OSError:
            pass
        if hmac.compare_digest(got, known):
            lively(conn)
            taken.append(conn)
        else:
            conn.close()

    server.settimeout(0.2)
    while not taken:
        try:
            conn, _ = server.accept()
        except socket.timeout:
            continue
        if threading.active_count() > 200:
            conn.close()
        else:
            threading.Thread(target=asked, args=(conn,), daemon=True).start()
    return taken[0]


def exactly(source, size):
    data = source.read(size)
    if len(data) != size:
        raise ConnectionError()
    return data


def full_of(what):
    path = base64.b64decode(what['p'])
    if path.startswith(b'/') or b'..' in path.split(b'/'):
        raise Told('path')
    root = os.fsencode('/to/%d' % what['r'])
    return os.path.join(root, path) if path else root


class Within:
    """
    The folder something goes in, opened and looked at once: from then on it
    is only reached through that, whatever takes the place of any folder.
    """

    def __init__(self, path):
        folder, self.name = os.path.split(path)
        try:
            self.at = opened(folder, b'', os.O_DIRECTORY)
        except OSError:
            raise Told('folder')

    def __enter__(self):
        return self

    def __exit__(self, *_):
        os.close(self.at)

    def kind(self):
        try:
            return kind_of(os.lstat(self.name, dir_fd=self.at)) or 'other'
        except FileNotFoundError:
            return None

    def clear(self):
        kind = self.kind()
        if kind == 'd':
            shutil.rmtree(self.name, dir_fd=self.at)
        elif kind:
            os.remove(self.name, dir_fd=self.at)

    def link(self, what):
        os.symlink(base64.b64decode(what['l']), self.name, dir_fd=self.at)
        os.chown(self.name, what['u'], what['g'], dir_fd=self.at, follow_symlinks=False)
        return marked(b'/proc/self/fd/%d/%s' % (self.at, self.name), what, follow_symlinks=False)

    def write(self, source, what):
        """Under another name first: whatever had this one keeps what it has under its others."""
        fd = os.open(PART, os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW | os.O_EXCL, 0o600, dir_fd=self.at)
        try:
            while True:
                at, size = HEAD.unpack(exactly(source, HEAD.size))
                if not size:
                    break
                part = memoryview(exactly(source, size))
                while part:
                    n = os.pwrite(fd, part, at)
                    part, at = part[n:], at + n
            os.ftruncate(fd, json.loads(source.readline())['s'])
            lost = dressed(fd, what)
        finally:
            os.close(fd)
        os.rename(PART, self.name, src_dir_fd=self.at, dst_dir_fd=self.at)
        return lost


def marked(file, what, **how):
    lost = 0
    for name, value in what['x']:
        try:
            os.setxattr(file, name, base64.b64decode(value), **how)
        except OSError:
            lost += 1
    return lost


def dressed(fd, what):
    """Whose it is comes first: it takes some of what may be done with it away."""
    os.chown(fd, what['u'], what['g'])
    os.chmod(fd, what['m'])
    lost = marked(fd, what)
    os.utime(fd, ns=(what['t'], what['t']))
    return lost


def read_again(all):
    os.sync()
    prints, seen = [], {}
    files = links = size = 0
    for root in all:
        for path in under(root):
            full = os.path.join(root, path)
            st = os.lstat(full)
            kind = kind_of(st)
            more = None
            if kind == 'l':
                more = base64.b64encode(os.readlink(full)).decode()
            if kind == 'f':
                files += 1
                if st.st_nlink > 1:
                    known = seen.get((st.st_dev, st.st_ino))
                    if known:
                        links += 1
                        prints.append((os.path.basename(root) + b'/' + path, known))
                        continue
                size += st.st_size
                digest = hashlib.sha256()
                fd = opened(root, path)
                try:
                    os.posix_fadvise(fd, 0, 0, os.POSIX_FADV_DONTNEED)
                    for at, part in blocks(fd, st.st_size):
                        digest.update(PLACE.pack(at) + part)
                finally:
                    os.close(fd)
                more = [st.st_size, digest.hexdigest()]
            look = looks(kind, st, more)
            if kind == 'f' and st.st_nlink > 1:
                seen[(st.st_dev, st.st_ino)] = look
            prints.append((os.path.basename(root) + b'/' + path, look))
    return {'files': files, 'bytes': size, 'links': links, 'sum': whole(prints)}


def has_room(all, fills):
    needed = {}
    for root, taken in zip(all, fills):
        disk = os.statvfs(root)
        spared = disk.f_blocks // 10 if os.environ.get('FLUI_FOLDER') == 'yes' else 0
        free = (disk.f_bavail - spared) * disk.f_frsize
        known = needed.setdefault(os.lstat(root).st_dev, [free, 0])
        known[1] += taken + taken // 20
    return not any(taken > free for free, taken in needed.values())


def received(source, answer, all):
    first = json.loads(source.readline())
    if len(first['fills']) != len(all):
        raise Told('volumes')
    for root in all:
        for name in os.listdir(root):
            if name != b'lost+found':
                with Within(os.path.join(root, name)) as there:
                    there.clear()
    if not has_room(all, first['fills']):
        return {'no': 'room'}
    answer({'go': True})
    folders, lost = {}, {}
    while True:
        what = json.loads(source.readline() or b'null')
        if what is None:
            raise ConnectionError()
        if 'end' in what:
            break
        path, kind = full_of(what), what['k']
        if path in all:
            folders[path] = what
            continue
        with Within(path) as there:
            was = there.kind()
            if was == 'd' and kind != 'd':
                for folder in [f for f in folders if (f + b'/').startswith(path + b'/')]:
                    del folders[folder]
            if was and was != kind or kind in 'lh':
                there.clear()
            if kind == 'gone':
                lost.pop(path, None)
            elif kind == 'd':
                if was != 'd':
                    os.mkdir(there.name, 0o700, dir_fd=there.at)
                folders[path] = what
            elif kind == 'l':
                lost[path] = there.link(what)
            elif kind == 'h':
                with Within(full_of({'r': what['r'], 'p': what['l']})) as first:
                    os.link(first.name, there.name, src_dir_fd=first.at, dst_dir_fd=there.at, follow_symlinks=False)
            else:
                lost[path] = there.write(source, what)
    for path in sorted(folders, reverse=True):
        fd = opened(path, b'', os.O_DIRECTORY)
        try:
            lost[path] = dressed(fd, folders[path])
        finally:
            os.close(fd)
    return {**read_again(all), 'lost': sum(lost.values())}


def copy():
    all = roots('/to')
    server = socket.create_server(('', PORT))
    conn = taken_from(server)
    server.close()
    source = conn.makefile('rb', 1 << 20)

    def answer(said):
        conn.sendall(json.dumps(said).encode() + b'\n')

    try:
        said = received(source, answer, all)
    except OSError as why:
        if why.errno not in (errno.ENOSPC, errno.EDQUOT):
            raise
        said = {'no': 'room'}
    answer(said)
    if 'no' in said:
        # Closed with something unread, what was just said would be lost.
        conn.shutdown(socket.SHUT_WR)
        until = time.monotonic() + 60
        while time.monotonic() < until and conn.recv(1 << 20):
            pass
        sys.exit(5)
    tell({'DONE': 'yes'})
`;
