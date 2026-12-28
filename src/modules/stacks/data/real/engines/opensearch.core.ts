import { FILES } from '../../step-scripts.core';
import type { CopyEngine } from './copy-engine.core';
import { noteOf } from '../../../core/copy-notes.core';

/**
 * Read and written again document by document. With half a processor for the
 * copy, 880,000 documents that filled 746 MB took 101 seconds. What takes
 * longer for its size is refused by how long it is expected to take.
 */
const MOST_BYTES = 700 * 1024 ** 2;
const MOST_DOCUMENTS = 850_000;
const MOST = `${MOST_BYTES / 1024 ** 2} MB or ${MOST_DOCUMENTS.toLocaleString('en-US')} documents`;
/** Of the 30 minutes, what a copy may be expected to take: the rest is for an estimate that is wrong. */
const MOST_MINUTES = 15;
/** Once the pace of these servers is known, there is less to be wrong about. */
const MOST_AT_ITS_PACE = 27;
/** Each is held open until it is read. A server allows 300 of them, for everybody: seven at once are what was tried. */
const MOST_SHARDS = 7;

/**
 * What both the look and the copy begin with. Its image has a Python and no
 * other tool that reads JSON.
 */
const COMMON = String.raw`
import base64, http.client, json, os, ssl, sys, time
from urllib.parse import quote

STARTED = time.monotonic()
def say(name, value): print('FLUI_COPY_%s=%s' % (name, value), flush=True)
opened = []
def refuse(why): say('REFUSED', why); let_go(); os._exit(4)
def fail(why): say('FAILED', why); let_go(); os._exit(5)
def let_go():
    held = [opened.pop() for _ in list(opened)]
    try: held and source.ask('DELETE', '/_search/point_in_time', {'pit_id': held})
    except (ConnectionError, Answered): pass

class Answered(Exception):
    def __init__(self, who, status, text): self.who, self.status, self.text = who, status, str(text)

def full(told): return any(s in told for s in ('flood', 'No space left', 'disk usage exceeded', 'create-index blocked'))

def blame(error):
    """Says whose answer it was: each of the two may refuse, and only one of them can be helped with more room."""
    if error.who == 'copy':
        if full(error.text): refuse('room')
        fail('refused')
    if error.status == 401: refuse('password')
    if error.status == 403: refuse('denied')
    if error.status == 429: fail('busy')
    fail('removed' if 'index_not_found' in error.text or 'search_context_missing' in error.text else 'source')

def ended(run):
    try: run()
    except ConnectionError: fail('gone')
    except Answered as error: blame(error)
    except Exception:
        let_go()
        os._exit(1)

class Server:
    def __init__(self, who, host, port, user, password):
        self.who, self.at = who, (host, int(port))
        self.login = 'Basic ' + base64.b64encode(('%s:%s' % (user, password)).encode()).decode()
        self.line = None
    def ask(self, method, path, body=None, kind='application/json', missing=None):
        if body is not None and not isinstance(body, bytes): body = json.dumps(body).encode()
        # One short of memory says so before it runs out of it, and is left alone for a while.
        for wait in (1, 2, 4, 8, 16, 32, None):
            status, text = self.once(method, path, body, kind)
            if status != 429 or wait is None: break
            time.sleep(wait)
        if status == 404 and missing is not None: return missing
        if status >= 400: raise Answered(self.who, status, text)
        return text
    def once(self, method, path, body, kind):
        try:
            if not self.line:
                self.line = http.client.HTTPSConnection(*self.at, timeout=120, context=ssl._create_unverified_context())
            self.line.request(method, path, body, {'Authorization': self.login, 'Content-Type': kind})
            answer = self.line.getresponse()
            return answer.status, answer.read()
        except (OSError, http.client.HTTPException):
            self.line = None
            raise ConnectionError()
    def read(self, *args, **more):
        answer = self.ask(*args, **more)
        return json.loads(answer) if isinstance(answer, bytes) else answer

source = Server('original', os.environ['FLUI_DB_HOST'], os.environ['FLUI_DB_PORT'], 'admin', os.environ.get('OPENSEARCH_INITIAL_ADMIN_PASSWORD', ''))

def own(name): return not name.startswith(('.', 'top_queries-', 'security-auditlog-'))
# Those of OpenSearch and its plugins. Any other that begins with a dot was made by somebody.
KNOWN = ('.opendistro', '.opensearch', '.plugins', '.kibana', '.tasks', '.ds-', '.ql', '.ltrstore', '.geospatial', '.knn', '.ml', '.replication', '.scheduler', '.async', '.query', '.watches', '.management', '.reporting', '.wlm', '.workload')

LARGE = 250_000
LARGE_A_SECOND = 2_000_000
# What came of it, with the reading and the waiting: 700 MB of them in 13 minutes on a busy server.
LARGE_READ_A_SECOND = 1_000_000
# Each value by itself: together they would be put in memory once more. Past what is asked for, a document is not even
# read, but only when nothing stored is asked for: to say the name of a thousand, all of them would be.
LENGTH = """if (params.held[0] > params.most) { return -1 }
int n = 0; for (def e : params._source.entrySet()) { n += e.getKey().length() + String.valueOf(e.getValue()).length() }
params.held[0] += n; return n"""
def length(most): return {'stored_fields': '_none_', '_source': False,
    'script_fields': {'n': {'script': {'source': LENGTH, 'params': {'held': [0], 'most': most}}}}}
# The original makes room again by itself, but not twice in a few seconds, and until it does it refuses everybody.
def rest(told):
    if told and max(told) > LARGE: time.sleep(sum(told) / LARGE_A_SECOND)

# Past 95% of its memory it refuses everybody, and it makes room only when it needs it.
def roomy(until, need=0):
    while time.monotonic() < until:
        nodes = source.read('GET', '/_nodes/stats/breaker?filter_path=nodes.*.breakers.parent').get('nodes', {}).values()
        held = [n.get('breakers', {}).get('parent', {}) for n in nodes]
        # One that does not say it is not waited for, and not asked for more than has to be read.
        if not held or any(p.get('limit_size_in_bytes', 0) <= 0 or 'estimated_size_in_bytes' not in p for p in held): return False
        if all(p['estimated_size_in_bytes'] < max(min(p['limit_size_in_bytes'] * 0.75, p['limit_size_in_bytes'] - need), p['limit_size_in_bytes'] * 0.4) for p in held): return True
        time.sleep(1)
    return False

def seconds(documents, small, large): return documents / 5800 + small / 3_300_000 + large / LARGE_READ_A_SECOND

ENOUGH = 10
def some_of(name, held, until):
    """How long some of its documents are, by chance, and whether it ended early, most likely on a large one."""
    told, large, small = [], 0, 0
    while len(told) < min(held, 1000) and small < 10_000_000:
        if not roomy(until): return told, True
        # A few at a time: past 1 MB the rest of an answer is not read.
        some = source.read('POST', '/%s/_search' % quote(name, ''), {'size': 100, 'track_total_hits': False,
            'query': {'function_score': {'random_score': {}}}, **length(1_000_000)})['hits']['hits']
        page = [n for n in (h['fields']['n'][0] for h in some) if n >= 0]
        rest(page)
        if not page: return told, True
        for n in page:
            told.append(n)
            if n <= LARGE: small += n; continue
            large += 1
            if large == ENOUGH: return told, True
    return told, False

def share(large, some, held, early):
    """How many of them are large, or None. One or two found by chance say nothing of it, and one it ended on would count too much."""
    if some >= held: return large / some
    if large == 0: return 0
    if large < 3 and not large == some > 1: return None
    return (large - 1) / (some - 1) if early else large / some

def expected(found, patient):
    """How many documents each index holds and how long they may take, by some of them: on its disk they are compressed, and
    nothing says how much. Its list of indexes counts what is nested in a document too. Also says of which nothing could be told."""
    until, plan, unknown, disk, whole = time.monotonic() + patient, {}, [], 0, 0
    left = sorted(found, key=lambda i: -int(i.get('pri.store.size') or 0))
    while left:
        i = left.pop(0)
        name, size = i['index'], int(i.get('pri.store.size') or 0)
        held = source.read('GET', '/%s/_count' % quote(name, ''))['count']
        now = time.monotonic()
        # The largest may not take the time of all the others.
        told, early = some_of(name, held, now + (until - now) / (2 if left else 1)) if held else ([], False)
        if not told:
            plan[name] = (held, seconds(held, size * max(whole / (disk or 1), 1), 0) if held else 0)
            if held and size > 1_000_000: unknown.append(name)
            continue
        large = [n for n in told if n > LARGE]
        part = share(len(large), len(told), held, early)
        if part is None and early: unknown.append(name)
        many = max(held * (part or 0), len(large))
        small = (held - many) * (sum(told) - sum(large)) / max(len(told) - len(large), 1)
        big = many * sum(large) / max(len(large), 1)
        disk += size; whole += small + big
        plan[name] = (held, seconds(held, small, big))
    return plan, unknown

def uses(made, *keys):
    """Whether it names one of them, however deep."""
    if isinstance(made, list): return any(uses(m, *keys) for m in made)
    return isinstance(made, dict) and any((k.endswith(keys) and isinstance(v, str)) or uses(v, *keys) for k, v in made.items())

def most_shards():
    told = source.read('GET', '/_cluster/settings?include_defaults=true&filter_path=*.search.max_open_pit_context')
    set_to = [int(v) for kind in ('transient', 'persistent', 'defaults') for v in told.get(kind, {}).get('search', {}).values()]
    return min(${MOST_SHARDS}, set_to[0] // 3) if set_to else ${MOST_SHARDS}

def look(patient=12):
    version = source.read('GET', '/')['version']['number']
    if [s for s in source.read('GET', '/_data_stream', missing={'data_streams': []})['data_streams'] if own(s['name'])]:
        refuse('unsupported A data stream')
    listed = source.read('GET', '/_cat/indices?format=json&bytes=b&expand_wildcards=all')
    found = [i for i in listed if own(i['index'])]
    hidden = sorted(i['index'] for i in listed if i['index'].startswith('.') and not i['index'].startswith(KNOWN))
    held = source.read('GET', '/_all?expand_wildcards=all') if found else {}
    for i in found:
        if i['status'] != 'open': refuse('unsupported The closed index "%s"' % i['index'])
        kept = held[i['index']]['mappings'].get('_source', {})
        if held[i['index']]['settings']['index'].get('derived_source', {}).get('enabled') == 'true':
            refuse('unsupported The index "%s", which puts its documents together again from its fields,' % i['index'])
        if uses(held[i['index']]['mappings'], 'model_id'): refuse('unsupported The index "%s", which uses a model,' % i['index'])
        if kept.get('enabled') is False or kept.get('includes') or kept.get('excludes'):
            refuse('unsupported The index "%s", which does not keep whole documents,' % i['index'])
    size = sum(int(i.get('pri.store.size') or 0) for i in found)
    say('DATABASE', 'opensearch'); say('TABLES', len(found)); say('BYTES', size)
    if hidden: say('NOTE', 'dotted ' + ', '.join(hidden))
    pipelines = {kind: {n: made for n, made in source.read('GET', '/%s/pipeline' % kind, missing={}).items() if own(n)} for kind in ('_ingest', '_search')}
    models = sorted({n for of in pipelines.values() for n, made in of.items() if uses(made, 'model_id', 'agent_id')})
    if models: say('NOTE', 'models ' + ', '.join(models))
    if size > ${MOST_BYTES} or sum(int(i['docs.count'] or 0) for i in found) > ${MOST_DOCUMENTS}: refuse('big ${MOST}')
    shards = [(i['index'], n) for i in found for n in range(int(held[i['index']]['settings']['index']['number_of_shards']))]
    if len(shards) > most_shards(): refuse('big %d shards' % most_shards())
    plan, unknown = expected(found, patient)
    if unknown: say('NOTE', 'unmeasured ' + ', '.join(sorted(unknown)))
    long = sum(took for _, took in plan.values())
    if long // 60 > ${MOST_MINUTES}: refuse('slow %d' % (long // 60))
    return version, plan, size, {i['index']: held[i['index']] for i in found}, shards, pipelines
`;

const LOOK = `${COMMON}
ended(lambda: say('MAJOR', look()[0]))
`;

const COPY = String.raw`${COMMON}
target = Server('copy', os.environ['FLUI_TO_HOST'], os.environ['FLUI_TO_PORT'], os.environ['FLUI_TO_USER'], open('${FILES}/to.password').read())
NOT_ITS_OWN = ('uuid', 'creation_date', 'provided_name', 'version', 'resize', 'routing', 'blocks', 'plugins', 'history')
# What it would do to a document that comes in, or shows, is put back at the end.
HELD_BACK = {'default_pipeline': '_none', 'final_pipeline': '_none', 'refresh_interval': '-1'}
AT_A_TIME = 1_000_000
MOST_IN_ONE = 24_000_000
KEPT = '5m'
reader = json.JSONDecoder()

def hits(text):
    """Each document as it is written, so that no number changes on the way."""
    at = text.index('"hits":[') + 8
    while text[at] != ']':
        hit, end = reader.raw_decode(text, at)
        body = text.index('"_source":', at) + 10
        _, over = reader.raw_decode(text, body)
        yield hit, text[body:over].replace('\n', ' ').replace('\r', ' ')
        at = end + 1 if text[end] == ',' else end

def put(lines):
    for wait in (1, 2, 4, 8, 16, None):
        told = target.ask('POST', '/_bulk?filter_path=errors,items.*.status,items.*.error', b''.join(lines), 'application/x-ndjson').decode()
        answer = json.loads(told)
        if not answer['errors']: return
        states = {i['index']['status'] for i in answer['items'] if i['index']['status'] >= 300}
        if full(told): refuse('room')
        if states != {429} or wait is None: fail('refused')
        time.sleep(wait)

class Shard:
    """What one shard held when the copy began, read in the order it is stored in."""
    def __init__(self, name, number):
        self.name, self.after, self.seen = name, None, 0
        self.id = source.read('POST', '/%s/_search/point_in_time?keep_alive=%s&preference=_shards:%d' % (quote(name, ''), KEPT, number))['pit_id']
        opened.append(self.id)
    def ask(self, size, **more):
        body = {'size': size, 'pit': {'id': self.id, 'keep_alive': KEPT}, 'track_total_hits': self.after is None, **more}
        if size: body['sort'] = ['_doc']
        if self.after is not None and size: body['search_after'] = [self.after]
        return source.ask('POST', '/_search', body).decode()

def whole(answer):
    told = answer['_shards']
    if told['failed'] or answer['timed_out']: fail('removed' if 'missing' in str(told) or 'not_found' in str(told) else 'source')
    return answer

def lengths(shard):
    """How long the next documents are, so that no more are asked for whole than the memory of the original holds."""
    found = whole(json.loads(shard.ask(1000, **length(AT_A_TIME))))
    if shard.after is None: shard.there = found['hits']['total']['value']
    told = [(h['sort'][0], h['fields']['n'][0]) for h in found['hits']['hits']]
    return told[:next((i for i, (_, n) in enumerate(told) if n < 0), None)]

# One that nobody else uses may never make room: the waiting ends, and it is read all the same.
patience = [300]
def before(longest, times):
    """A large document takes 15 times its length in the memory of the original to be measured, and 4 to be read: some more is waited for."""
    if longest <= LARGE or patience[0] <= 0: return
    began = time.monotonic()
    roomy(began + min(20, patience[0]), longest * times)
    patience[0] -= time.monotonic() - began

class Pace:
    """What was expected was measured elsewhere: these servers may be slower, and a copy that cannot end in time is not worth the reading."""
    def __init__(self, plan):
        self.plan, self.done, self.began, self.past = plan, 0, time.monotonic(), [(0, 0)]
        self.of = {name: {'seen': 0, 'took': 0, 'last': []} for name in plan}
    def left(self):
        """By what was expected of each index, or by what its documents turned out to be when that was far too little."""
        total = 0
        for name, (held, expected) in self.plan.items():
            of = self.of[name]
            more = max(held - of['seen'], 0)
            if not more: continue
            # Large ones may all have come first: a few say nothing of the others, and those just read are asked too.
            if of['took'] <= expected * 1.5 or of['seen'] < 1000: total += max(expected - of['took'], 0); continue
            total += more * min(of['took'] / of['seen'], sum(t for _, t in of['last']) / sum(n for n, _ in of['last']))
        return total
    def read(self, name, told):
        large, of = sum(n for n in told if n > LARGE), self.of[name]
        took = seconds(len(told), sum(told) - large, large)
        self.done += took; of['took'] += took; of['seen'] += len(told); of['last'].append((len(told), took))
        while sum(n for n, _ in of['last'][1:]) >= 1000: of['last'].pop(0)
        reading = time.monotonic() - self.began - (300 - patience[0])
        self.past.append((reading, self.done))
        while reading - self.past[1][0] >= 300: self.past.pop(0)
        if reading < 180: return
        # One that has become slower is as slow as in its last five minutes.
        then, had = self.past[0]
        pace = max(reading / self.done, (reading - then) / (self.done - had))
        # The look and the waiting are in the same 30 minutes.
        long = (time.monotonic() - STARTED + self.left() * pace) // 60
        if long > ${MOST_AT_ITS_PACE}: refuse('slow %d' % long)

def documents(shards, pace):
    """All of them as they were at one moment: what is written meanwhile is not seen."""
    began, longest = time.monotonic(), 0
    for at, shard in enumerate(shards):
        while True:
            before(longest, 20)
            told = lengths(shard)
            if not told: break
            size, longest = len(told), max(n for _, n in told)
            if longest > MOST_IN_ONE: refuse('unsupported The index "%s", with a document of more than %d MB,' % (shard.name, MOST_IN_ONE // 1_000_000))
            before(longest, 10)
            answer = shard.ask(size)
            # What comes before the documents and is not one of them.
            whole(json.loads(answer[:answer.index(',"hits":[')] + '}}'))
            lines = []
            for hit, body in hits(answer):
                to = {'_index': hit['_index'], '_id': hit['_id']}
                if '_routing' in hit: to['routing'] = hit['_routing']
                lines.append((json.dumps({'index': to}) + '\n' + body + '\n').encode())
                shard.after = hit['sort'][0]
            if len(lines) != size or shard.after != told[-1][0]: fail('lost ' + shard.name)
            put(lines)
            shard.seen += size
            rest([n for _, n in told])
            pace.read(shard.name, [n for _, n in told])
            # The others wait their turn, and would be let go of meanwhile.
            if time.monotonic() - began > 60:
                for other in shards[at + 1:]: whole(json.loads(other.ask(0)))
                began = time.monotonic()
        if shard.seen != shard.there: fail('lost ' + shard.name)

def copy():
    version, plan, size, found, shards, pipelines = look(120)
    for _ in range(60):
        try: there = target.read('GET', '/')['version']['number']; break
        except (ConnectionError, Answered): time.sleep(2)
    else: refuse('unreachable')
    if size > int(os.environ['FLUI_MOST_BYTES']): refuse('room')
    number = lambda v: [int(n) for n in v.split('-')[0].split('.')]
    if number(there) < number(version): refuse('version %s %s' % (version, there))
    kept = source.read('GET', '/_cluster/state/metadata?filter_path=metadata.stored_scripts')
    for name, made in kept.get('metadata', {}).get('stored_scripts', {}).items():
        target.ask('PUT', '/_scripts/' + quote(name, ''), {'script': made})
    for kind, made_of in pipelines.items():
        for name, made in made_of.items(): target.ask('PUT', '/%s/pipeline/%s' % (kind, quote(name, '')), made)
    back = {}
    for name, made in found.items():
        settings = {k: v for k, v in made['settings']['index'].items() if k not in NOT_ITS_OWN}
        back[name] = {k: settings.get(k) for k in HELD_BACK}
        settings.update(HELD_BACK)
        target.ask('PUT', '/' + quote(name, ''), {'settings': {'index': settings}, 'mappings': made['mappings'], 'aliases': made['aliases']})
    shards = [Shard(*s) for s in shards]
    documents(shards, Pace(plan))
    let_go()
    for name, settings in back.items():
        target.ask('PUT', '/%s/_settings' % quote(name, ''), {'index': settings})
        target.ask('POST', '/%s/_refresh' % quote(name, ''))
        if target.read('GET', '/%s/_count' % quote(name, ''))['count'] != sum(s.seen for s in shards if s.name == name): fail('lost ' + name)
    # Last, or they would add to the indexes that are made.
    for t in source.read('GET', '/_component_template', missing={}).get('component_templates', []):
        if own(t['name']): target.ask('PUT', '/_component_template/' + t['name'], t['component_template'])
    for t in source.read('GET', '/_index_template', missing={}).get('index_templates', []):
        if own(t['name']): target.ask('PUT', '/_index_template/' + t['name'], t['index_template'])
    for name, made in source.read('GET', '/_template', missing={}).items():
        if own(name): target.ask('PUT', '/_template/' + quote(name, ''), made)
    say('DONE', 'yes')

ended(copy)
`;

export const OPENSEARCH: CopyEngine = {
  port: 9200,
  shell: 'bash',
  takesSteps: false,
  look: `if ! command -v python3 > /dev/null; then echo MISSING:python3; exit 4; fi\npython3 - << 'FLUI_LOOK'\n${LOOK}\nFLUI_LOOK`,
  copy: `if ! command -v python3 > /dev/null; then echo FLUI_COPY_REFUSED="unsupported An image without Python"; exit 4; fi\nexec python3 ${FILES}/copy.py`,
  files: { 'copy.py': COPY },
  signIn: (first) => {
    const password = first('OPENSEARCH_INITIAL_ADMIN_PASSWORD');
    return password
      ? { user: 'admin', database: 'opensearch', password }
      : null;
  },
  noted: [
    noteOf(
      'what_is_copied',
      `Of OpenSearch, up to ${MOST}, the indexes are copied with their mappings, aliases and documents, together with its stored scripts, pipelines and templates. Its users, roles, dashboards and policies are not. What was written but not yet searchable when the copy began is left out.`,
    ),
    noteOf(
      'secrets_in_copy',
      'Scripts, pipelines and templates are copied as they are written, so a password or a key somebody typed into one is in the copy too.',
    ),
    noteOf(
      'original_slowed',
      'Documents of more than 250 KB are read slowly, 1 to 2 MB a second, so that the original keeps memory for everybody else. It can still refuse a request now and then while they are read.',
    ),
  ],
};
