/** What copies a SQLite database that is in use, whole and at one moment. */
export const VOLUMES_SQLITE = String.raw`class Busy(Exception):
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
    return None if any(own in why for own in ITS_OWN) else False`;
