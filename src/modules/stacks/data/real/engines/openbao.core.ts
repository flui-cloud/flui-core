import axios, { type AxiosInstance } from 'axios';
import { DATA_COPY_IMAGE } from '../../../../../config/platform-images.config';
import { STEP_MINUTES } from '../../step-job.core';
import {
  CopyRefused,
  EngineCopy,
  EngineFacts,
  EngineSource,
  aFewAtATime,
  counted,
  saidIn,
} from './engine-copy';
import { OPENBAO_SCRIPT } from './openbao-script.core';
import {
  MOST_MINUTES,
  SOURCE,
  UNREACHABLE,
  byPython,
  whyStopped,
} from './python-copy.core';
import { noteOf } from '../../../core/copy-notes.core';

const PORT = 8200;
const MIB = 1024 ** 2;
const TOKEN = 'OPENBAO_TOKEN';
/** Of secrets and folders. */
const MOST = 10_000;

const NOT_OPENED =
  'Nobody opened it yet, or Flui has no way in, so there are no secrets it can copy. Leave it empty.';
const LOCKED =
  'It is locked, so its secrets cannot be read. Wait until it is open, then ask again.';
const DENIED =
  'It no longer accepts the access token Flui knows, so its secrets cannot be read.';

class Denied extends CopyRefused {}

interface Mount {
  type: string;
  options: { version?: string } | null;
}
/** Those every one has, which hold nothing of anybody. */
const OF_ITS_OWN = new Set(['system', 'identity', 'cubbyhole', 'ns_system']);

/** Half of what was measured with half a processor, and a fourth: each is written to its disk by itself. */
const SECRETS_PER_SECOND = 25;
const VERSIONS_PER_SECOND = 100;

const pathOf = (name: string): string =>
  `/v1/${name.split('/').map(encodeURIComponent).join('/')}`;

type Listed = {
  keys?: string[];
  key_info?: Record<string, { current_version?: number }>;
} | null;

const listOf = (http: AxiosInstance, folder: string): Promise<Listed> =>
  answerOf(http, `${pathOf(folder)}?list=true`);

/**
 * What they are called, and how often each was written if its server says it of
 * a whole folder. No value is ever asked, and no version of one.
 */
async function secretsIn(
  http: AxiosInstance,
  root: string,
  room: { left: number },
): Promise<Map<string, number | undefined>> {
  const found = new Map<string, number | undefined>();
  let folders = [root];
  while (folders.length) {
    const inside = await aFewAtATime(folders, (folder) => listOf(http, folder));
    const next: string[] = [];
    inside.forEach((said, i) => {
      const names = said?.keys ?? [];
      for (const name of names) {
        if (name.endsWith('/')) next.push(folders[i] + name);
        else
          found.set(folders[i] + name, said.key_info?.[name]?.current_version);
      }
      room.left -= names.length;
    });
    if (room.left < 0) {
      throw new CopyRefused(
        `It has more than ${MOST.toLocaleString('en-US')} secrets and folders, which is the most Flui copies. Leave it empty.`,
      );
    }
    folders = next;
  }
  return found;
}

/** One by one is a minute and more when its server is far away. */
async function numberedIn(
  http: AxiosInstance,
  mount: string,
  room: { left: number },
): Promise<number[]> {
  const { left } = room;
  const known = await secretsIn(http, `${mount}detailed-metadata/`, room).catch(
    (error) => {
      // A token may see each of them, and not a folder at once.
      if (error instanceof Denied) return null;
      throw error;
    },
  );
  const reached = [...(known?.values() ?? [])].filter((n) => n !== undefined);
  if (known?.size && reached.length === known.size) return reached;
  room.left = left;
  const names = await secretsIn(http, `${mount}metadata/`, room);
  return aFewAtATime([...names.keys()], async (name) =>
    Number((await answerOf(http, pathOf(name)))?.current_version ?? 0),
  );
}

async function answerOf(
  http: AxiosInstance,
  path: string,
): Promise<Record<string, unknown> | null> {
  const { status, data } = await http.get(path);
  if (status === 404) return null;
  if (status === 403) throw new Denied(DENIED);
  // What it answered may name what is in it.
  if (status !== 200) throw new Error(`HTTP ${status}`);
  return data.data ?? data;
}

async function look({
  ask,
  env,
  port,
  through,
}: EngineSource): Promise<EngineFacts> {
  const token = env.get(TOKEN);
  if (!token) throw new CopyRefused(NOT_OPENED);
  const { secrets, others, namespaces } = await through(port, async (at) => {
    const http = axios.create({
      baseURL: `http://127.0.0.1:${at}`,
      headers: { 'X-Vault-Token': token },
      timeout: 20_000,
      maxRedirects: 0,
      validateStatus: () => true,
    });
    const { sealed, initialized } = await answerOf(http, '/v1/sys/seal-status');
    if (!initialized) throw new CopyRefused(NOT_OPENED);
    if (sealed) throw new CopyRefused(LOCKED);
    const mounts = Object.entries(
      (await answerOf(http, '/v1/sys/mounts')) as Record<string, Mount>,
    );
    const room = { left: MOST };
    let count = 0;
    let versions = 0;
    for (const [path, { type, options }] of mounts) {
      if (type !== 'kv') continue;
      if (options?.version !== '2') {
        count += (await secretsIn(http, path, room)).size;
        continue;
      }
      const reached = await numberedIn(http, path, room);
      count += reached.length;
      versions += reached.reduce((n, at) => n + at, 0);
    }
    const minutes = Math.ceil(
      (count / SECRETS_PER_SECOND + versions / VERSIONS_PER_SECOND) / 60,
    );
    if (minutes > MOST_MINUTES) {
      throw new CopyRefused(
        `It has ${counted(count, 'secret')}, written ${versions.toLocaleString('en-US')} times in all. The copy has to write each time again, also for versions that are gone, so that they keep their numbers. That may take ${minutes} minutes, and a copy has to end within ${STEP_MINUTES}. Leave it empty.`,
      );
    }
    const inside = await answerOf(http, '/v1/sys/namespaces?list=true').catch(
      () => null,
    );
    return {
      secrets: count,
      others: mounts
        .filter(([, m]) => m.type !== 'kv' && !OF_ITS_OWN.has(m.type))
        .map(([path, m]) => `${path.replace(/\/$/, '')} (${m.type})`),
      namespaces: ((inside?.keys ?? []) as string[]).length,
    };
  });
  const said = await ask([
    'sh',
    '-c',
    'du -sk /openbao/data 2> /dev/null; exit 0',
  ]);
  const bytes = (Number.parseInt(said, 10) || 0) * 1024;
  return {
    database: counted(secrets, 'secret'),
    own: false,
    tables: 0,
    bytes,
    major: null,
    leftOut: [],
    noted: [
      noteOf(
        'secrets_in_copy',
        `the copy is given ${counted(secrets, 'secret')} of the original as they are, with all their versions, and its access policies. Whoever may use the copy can read them, and what they open is opened from the copy too.`,
      ),
      noteOf(
        'left_out',
        'it is opened with keys of its own. The keys, access tokens, sessions and ways to sign in of the original are not copied, so nothing that opens the original opens the copy.',
      ),
      noteOf(
        'what_is_copied',
        'a version that was deleted stays deleted, and its content is not copied. The dates are those of the copy, so a version that is to expire has its whole time again.',
      ),
      noteOf(
        'read_is_logged',
        'if the original keeps an audit log, it notes that its secrets were read.',
      ),
      ...(others.length
        ? [
            noteOf(
              'left_out',
              `these are not copied, because they make passwords and certificates in other systems, and a copy of them would change or remove those of the original: ${others.join(', ')}.`,
            ),
          ]
        : []),
      ...(namespaces
        ? [
            noteOf(
              'left_out',
              `it has ${counted(namespaces, 'namespace')} inside, and what is in ${namespaces === 1 ? 'it' : 'them'} is not copied.`,
            ),
          ]
        : []),
    ],
    tells: {},
    memory: { requests: 48 * MIB, limits: 192 * MIB },
    disk: { requests: 16 * MIB, limits: 64 * MIB },
    fills: bytes + 64 * MIB,
  };
}

const REASONS = {
  locked: LOCKED,
  denied: DENIED,
  incomplete: 'Not all the secrets reached the copy. Ask again.',
  source: SOURCE,
  unreachable: UNREACHABLE,
};

/**
 * Secret by secret, into one with keys of its own. Its files are never copied:
 * they hold its sessions and what it has to take back elsewhere, and a copy
 * that starts from them does so.
 */
export const OPENBAO_COPY: EngineCopy = {
  defaultPort: PORT,
  image: DATA_COPY_IMAGE,
  holds: 'secrets',
  keptAs: TOKEN,
  emptyBecause: 'whoever may use the copy could read all of them',
  look,
  signIn: (env, original) => {
    const [to, from] = [env.get(TOKEN), original.get(TOKEN)];
    return to && from ? { 'to.token': to, 'from.token': from } : null;
  },
  files: byPython(OPENBAO_SCRIPT),
  whyNot: (log) => whyStopped(log, REASONS),
  howMuch: (log) => {
    const said = (name: string) => Number(saidIn(log, name) ?? 0);
    return saidIn(log, 'DONE')
      ? `${counted(said('SECRETS'), 'secret')} with all their versions, and ${counted(said('RULES'), 'access rule')}.`
      : '';
  },
};
