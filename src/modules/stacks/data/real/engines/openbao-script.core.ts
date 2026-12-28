/** What the job runs. It says how many secrets there were, and never a name or a value. */
export const OPENBAO_SCRIPT = String.raw`import http.client, json
from datetime import datetime, timezone
from urllib.parse import quote

FILES = os.environ.get('FLUI_FILES', '/flui')


class Vault:
    def __init__(self, host, port, token, name):
        self.http = http.client.HTTPConnection(host, int(port), timeout=60)
        with open('%s/%s' % (FILES, token)) as f:
            self.token = f.read().strip()
        for _ in range(30):
            try:
                self.http.request('GET', '/v1/sys/seal-status')
                said = json.loads(self.http.getresponse().read())
                break
            except (OSError, http.client.HTTPException):
                self.http.close()
                time.sleep(2)
        else:
            refuse(name)
        if said['sealed']:
            refuse('locked' if name == 'source' else name)

    def ask(self, how, path, body=None, version=None):
        """What it said, untouched. Null when nothing is there."""
        more = '?list=true' if how == 'LIST' else '?version=%d' % version if version else ''
        self.http.request('GET' if how == 'LIST' else how, '/v1/' + quote(path) + more, body and body.encode(), {'X-Vault-Token': self.token})
        answer = self.http.getresponse()
        said = answer.read().decode()
        if answer.status == 404 and how in ('GET', 'LIST'):
            return None
        if answer.status == 403:
            refuse('denied')
        if answer.status not in (200, 204):
            # Never what it said: a refusal may quote what it was sent.
            raise Told('%s %d' % (path.split('/')[0] if path.startswith('sys') else how, answer.status))
        return said

    def data(self, how, path):
        said = self.ask(how, path)
        return json.loads(said)['data'] if said else None

    def names(self, path):
        found = self.data('LIST', path)
        return found['keys'] if found else []


def written(text, *names):
    """What stands under these names, letter for letter: a number may be longer than a program keeps it."""
    at = 0
    for name in names:
        at = text.index('"%s":' % name, at) + len(name) + 3
    return text[at:json.JSONDecoder().raw_decode(text, at)[1]]


def walk(vault, root, folder=''):
    for name in vault.names(root + folder):
        if name.endswith('/'):
            yield from walk(vault, root, folder + name)
        else:
            yield folder + name


def is_past(moment):
    if not moment:
        return False
    at = datetime.strptime(moment[:19], '%Y-%m-%dT%H:%M:%S').replace(tzinfo=timezone.utc)
    return at <= datetime.now(timezone.utc)


KEPT = ('max_versions', 'cas_required', 'delete_version_after', 'custom_metadata')


def with_versions(source, target, mount, name):
    """Each version with its number. In place of one that was deleted there is an empty one, deleted too."""
    about = source.data('GET', mount + 'metadata/' + name)
    if not about:
        return 0
    target.ask('POST', mount + 'metadata/' + name, json.dumps({k: about[k] for k in KEPT if about.get(k)}))
    at = mount + 'data/' + name
    gone, copied = [], 0
    for n in range(1, about['current_version'] + 1):
        said = None
        version = about['versions'].get(str(n))
        if version and not version['destroyed'] and not is_past(version['deletion_time']):
            said = source.ask('GET', at, version=n)
        value = written(said, 'data', 'data') if said else '{}'
        target.ask('POST', at, '{"options":{"cas":%d},"data":%s}' % (n - 1, value))
        if said:
            back = target.ask('GET', at, version=n)
            if not back or written(back, 'data', 'data') != value:
                refuse('incomplete')
            copied += 1
        elif version:
            gone.append(n)
    if gone:
        target.ask('POST', mount + 'destroy/' + name, json.dumps({'versions': gone}))
    return 1 if copied else 0


def as_it_is(source, target, mount, name):
    said = source.ask('GET', mount + name)
    if not said:
        return 0
    target.ask('POST', mount + name, written(said, 'data'))
    back = target.ask('GET', mount + name)
    if not back or written(back, 'data') != written(said, 'data'):
        refuse('incomplete')
    return 1


def copy():
    env = os.environ
    source = Vault(env['FLUI_DB_HOST'], env['FLUI_DB_PORT'], 'from.token', 'source')
    target = Vault(env['FLUI_TO_HOST'], env['FLUI_TO_PORT'], 'to.token', 'unreachable')
    there, has = source.data('GET', 'sys/mounts'), target.data('GET', 'sys/mounts')
    secrets = mounts = rules = 0
    for mount, about in there.items():
        if about['type'] != 'kv':
            continue
        version = (about['options'] or {}).get('version', '1')
        known = has.get(mount)
        if known and ((known['options'] or {}).get('version', '1') != version or known['type'] != 'kv'):
            target.ask('DELETE', 'sys/mounts/' + mount[:-1])
            known = None
        if not known:
            target.ask('POST', 'sys/mounts/' + mount[:-1], json.dumps({'type': 'kv', 'description': about['description'], 'options': {'version': version}}))
        if version == '2':
            # One that was just made is not ready at once.
            for _ in range(30):
                try:
                    target.ask('LIST', mount + 'metadata/')
                    break
                except Told:
                    time.sleep(1)
            set_up = source.data('GET', mount + 'config') or {}
            target.ask('POST', mount + 'config', json.dumps({k: set_up[k] for k in KEPT if set_up.get(k)}))
            secrets += sum(with_versions(source, target, mount, n) for n in walk(source, mount + 'metadata/'))
        else:
            secrets += sum(as_it_is(source, target, mount, n) for n in walk(source, mount))
        mounts += 1
    for name in source.names('sys/policies/acl'):
        if name != 'root':
            rule = source.data('GET', 'sys/policies/acl/' + name)
            target.ask('POST', 'sys/policies/acl/' + name, json.dumps({'policy': rule['policy']}))
            rules += 1
    tell({'SECRETS': secrets, 'MOUNTS': mounts, 'RULES': rules, 'SECONDS': int(time.monotonic() - START), 'DONE': 'yes'})
`;
