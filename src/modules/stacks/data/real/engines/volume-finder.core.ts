/** What looks for the original in what is sent. */
export const VOLUMES_FINDER = String.raw`class Finder:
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
        self.see(0, text)`;
