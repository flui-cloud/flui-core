/** What sends each file as it is at one moment, and once more what changed meanwhile. */
export const VOLUMES_SENDER = String.raw`class Sender:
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
        found = {**self.finder.told(), 'UNSEARCHED': len(self.unsearched)}
        tell({'FIRST_' + what: many for what, many in found.items()})
        # Nobody is stopped for files that would not be kept.
        if STAYS and any(found.values()):
            refuse('leads')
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
        tell({'TAKEN': 'yes'})`;
