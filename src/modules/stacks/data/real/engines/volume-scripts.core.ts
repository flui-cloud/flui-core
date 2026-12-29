import { VOLUMES_FINDER } from './volume-finder.core';
import { VOLUMES_SENDER } from './volume-sender.core';
import { VOLUMES_SHARED } from './volume-shared.core';
import { VOLUMES_SQLITE } from './volume-sqlite.core';

export { RECEIVE_VOLUMES } from './volume-receive.core';

/**
 * Reads the volumes of an application that goes on using them, and sends what
 * is on them. The names of files stay between the two jobs: only how many
 * there are is ever printed.
 */
export const SEND_VOLUMES = String.raw`${VOLUMES_SHARED}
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
# What nothing keeps apart from the original later on.
STAYS = os.environ.get('FLUI_STAYS') == 'yes'
AGAIN = '/tmp/again'
WAITS = 2400
# A page that is already changed in memory changes again without a word, until it is on its disk.
SETTLED = 120 * 10 ** 9


${VOLUMES_FINDER}


${VOLUMES_SENDER}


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


${VOLUMES_SQLITE}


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
