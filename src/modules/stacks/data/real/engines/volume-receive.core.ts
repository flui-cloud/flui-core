import { VOLUMES_SHARED } from './volume-shared.core';

/** Writes what one job sends on the volumes of the copy, and reads it once more from their disk. */
export const RECEIVE_VOLUMES = String.raw`${VOLUMES_SHARED}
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
