import {
  dumpContentsFrom,
  DumpContents,
} from '../../backups/services/logical-dump-postgres.util';
import { dumpScript } from '../../backups/services/logical-dump.util';
import {
  fetchScript,
  loadFetches,
  loadScript,
} from '../../backups/services/logical-load.util';
import {
  CopyJob,
  copyEnv,
  copyFiles,
  lookScript,
} from '../data/real/copy-scripts.core';
import {
  dumpEnv,
  dumpFetches,
  dumpFiles,
} from '../data/restored/restored-scripts.core';
import { StepFiles, familyOf } from '../data/step-scripts.core';
import * as lastBackup from '../last-backup/last-backup-job.core';
import { DESCRIBED_BEFORE } from './described-before';
import { Server, inside } from './postgres-servers';

const POSTGRES = familyOf('postgres');
const MARIADB = familyOf('mariadb');
const HERE = '127.0.0.1';

/** Keeps what it is given in a folder of the container. */
const RCLONE = `#!/bin/sh
at="/store/$(basename "$2")"
case "$1" in
  rcat) cat > "$at" ;;
  copyto) cat "$2" > "/store/$(basename "$3")" ;;
  cat) cat "$at" ;;
  lsf) if [ -e "$at" ]; then echo there; fi ;;
  size) echo "{\\"count\\":1,\\"bytes\\":$(wc -c < "/store/$(basename "$3")")}" ;;
esac
`;
const REMOTES = {
  FLUI_REMOTE: 'flui:b/dump',
  FLUI_REMOTE_DATABASE: 'flui:b/roles',
};

const must = (ran: ReturnType<typeof inside>): string => {
  if (ran.status !== 0) throw new Error(`${ran.stderr}\n${ran.stdout}`);
  return ran.stdout.trim();
};

function put(container: string, folder: string, files: StepFiles): void {
  const writes = Object.entries(files).map(
    ([name, text]) =>
      `base64 -d > ${folder}/${name} <<'E'\n${Buffer.from(text as string).toString('base64')}\nE`,
  );
  const script = `rm -rf ${folder}; mkdir -m 777 ${folder}\n${writes.join('\n')}\nchmod -R a+rx ${folder}`;
  must(inside(container, ['sh', '-e'], { as: 'root', input: script }));
}

export interface Copying {
  from: Server;
  to: Server;
  declared: string;
  job: CopyJob;
  /** How its script is started, when it is not simply run to its end. */
  started?: string;
  /** Of a MariaDB, whose original may keep the password of root to itself. */
  mariadb?: { root: boolean };
}

const familyIn = ({ mariadb }: Pick<Copying, 'mariadb'>) =>
  mariadb ? MARIADB : POSTGRES;
const runsAs = ({ mariadb }: Pick<Copying, 'mariadb'>) => ({
  as: mariadb ? 'mysql' : 'postgres',
});

const RUN = 'sh /flui/main';
/** Waits, for a minute at most, until somebody asks that of it. */
export const untilAsked = (what: string, { port, user }: Server): string =>
  `for _ in $(seq 1 600); do [ -z "$(PGPASSWORD=pw psql -h ${HERE} -p ${port} -U '${user}' -d postgres -X -tA -c "SELECT 1 FROM pg_stat_activity WHERE query ILIKE '${what}%' AND pid <> pg_backend_pid()" 2> /dev/null)" ] || break; sleep 0.05; done`;
export const untilRowsOf = (table: string, at: Server): string =>
  untilAsked(`COPY ${table}`, at);
/** All of it stopped at once, as a pod is that goes with its server. */
export const killedOnce = (happens: string): string =>
  `(setsid ${RUN} & P=$!; ${happens}; kill -KILL -$P; wait $P)`;
/** Two of them at the same thing, each with all it needs, one a while after the other. */
export const twice = (
  after: number | string,
  /** Waits this long before what the first one loads without the owners. */
  held = 0,
): string => `(O=$(mktemp -d); mkdir "$O/pipe" "$O/ended"; cp -R /flui "$O/flui"
sed -i "s#/flui/#$O/flui/#g; s#/pipe#$O/pipe#g; s#/ended#$O/ended#g" "$O"/flui/*
if [ -e /flui/fetch ]; then PATH="$O/flui:$PATH" sh "$O/flui/fetch" > /dev/null 2>&1 & fi
mkdir "$O/held"; printf '%s\n' '#!/bin/bash' 'case " $* " in *" --no-owner "*) sleep ${held} ;; esac' "exec $(command -v pg_restore) \\"\\$@\\"" > "$O/held/pg_restore"; chmod +x "$O/held/pg_restore"
PATH="$O/held:$PATH" sh "$O/flui/main" & A=$!; ${typeof after === 'number' ? `sleep ${after}` : after}; ${RUN}; B=$?; wait $A; A=$?; echo "ended $A $B"; [ $A = 0 ] || [ $B = 0 ])`;

/** As the jobs run them, but for how often they look whether the other side is ready. */
const sooner = (files: StepFiles): StepFiles =>
  Object.fromEntries(
    Object.entries(files).map(([name, text]) => [
      name,
      (text as string).replaceAll(/\bsleep 1(?=;|$)/gm, 'sleep 0.1'),
    ]),
  );

const signsIn = ({
  from,
  declared,
  mariadb,
}: Copying): Record<string, string> => ({
  FLUI_DB_HOST: HERE,
  FLUI_DB_PORT: `${from.port}`,
  ...(mariadb
    ? {
        MARIADB_USER: from.user,
        MARIADB_PASSWORD: 'pw',
        MARIADB_DATABASE: declared,
        ...(mariadb.root ? { MARIADB_ROOT_PASSWORD: 'pw' } : {}),
      }
    : {
        POSTGRES_USER: from.user,
        POSTGRES_DB: declared,
        POSTGRES_PASSWORD: 'pw',
      }),
});

function live(asked: Copying) {
  const { from, job } = asked;
  put(from.container, '/flui', copyFiles(familyIn(asked), job));
  return inside(from.container, ['sh', '-c', asked.started ?? RUN], {
    ...runsAs(asked),
    env: {
      ...copyEnv(job, { host: HERE, port: from.port }),
      ...signsIn(asked),
    },
  });
}

function ordinaryDump(asked: Copying): string {
  const { container } = asked.from;
  put(container, '/flui', { rclone: RCLONE });
  put(container, '/store', {});
  return must(
    inside(container, ['bash', '-c', dumpScript(familyIn(asked))], {
      ...runsAs(asked),
      env: { ...signsIn(asked), ...REMOTES },
    }),
  );
}

function lastDump(asked: Copying): string {
  const { from, declared, mariadb } = asked;
  const { container } = from;
  put(container, '/store', {});
  put(container, '/scratch', {});
  put(container, '/flui', {
    rclone: RCLONE,
    password: 'pw',
    dump: lastBackup.dumpScript(familyIn(asked)),
    store: lastBackup.storeScript(),
  });
  const said = must(
    inside(container, ['bash', '/flui/dump'], {
      ...runsAs(asked),
      env: {
        FLUI_DB_HOST: HERE,
        FLUI_DB_PORT: `${from.port}`,
        FLUI_DB_USER: mariadb?.root ? 'root' : from.user,
        FLUI_DB_NAME: declared,
        FLUI_MOST_BYTES: '1000000000',
      },
    }),
  );
  must(
    inside(container, ['sh', '-c', 'PATH="/flui:$PATH" exec sh /flui/store'], {
      ...runsAs(asked),
      env: { ...REMOTES, FLUI_MOST_BYTES: '1000000000' },
    }),
  );
  return said;
}

/** What is stored goes to the other container as it is; the names of what there is. */
function carried(asked: Pick<Copying, 'from' | 'to' | 'mariadb'>): string[] {
  const { from, to } = asked;
  const stored = must(
    inside(
      from.container,
      [
        'sh',
        '-ec',
        'cd /store; for f in *; do echo "$f $(base64 < "$f" | tr -d "\\n")"; done',
      ],
      runsAs(asked),
    ),
  )
    .split('\n')
    .map((line) => line.split(' '));
  put(to.container, '/store', {});
  for (const [name, bytes] of stored) {
    must(
      inside(to.container, ['sh', '-c', `base64 -d > /store/${name}`], {
        ...runsAs(asked),
        input: bytes,
      }),
    );
  }
  return stored.map(([name]) => name);
}

const bothSides = ({ started = RUN }: Pick<Copying, 'started'>) =>
  `PATH="/flui:$PATH" sh /flui/fetch > /dev/null 2>&1 & F=$!; ${started}; L=$?; [ $L = 0 ] || kill $F 2> /dev/null; wait $F && exit $L`;

function loaded(
  asked: Copying,
  held: DumpContents,
  stored: string[] = carried(asked),
) {
  const { from, to, declared, job } = asked;
  const facts = {
    user: from.user,
    declared,
    database: held.database,
    bytes: held.bytes ?? null,
    major: null,
    hasDescription: stored.includes('roles'),
  };
  put(
    to.container,
    '/flui',
    sooner({
      ...dumpFiles(familyIn(asked), job, facts),
      rclone: RCLONE,
      fetch: fetchScript(dumpFetches(familyIn(asked), facts)),
    }),
  );
  put(to.container, '/pipe', {});
  put(to.container, '/ended', {});
  return inside(to.container, ['bash', '-c', bothSides(asked)], {
    ...runsAs(asked),
    env: { ...dumpEnv(job, facts), ...REMOTES },
  });
}

/** Every way the data of one database gets into another, with the scripts the jobs run. */
export const WAYS: Record<
  string,
  (asked: Copying) => ReturnType<typeof inside>
> = {
  'from the original': live,
  'from a backup': (asked) =>
    loaded(asked, dumpContentsFrom(ordinaryDump(asked))),
  'from the last backup of an instance': (asked) =>
    loaded(asked, dumpContentsFrom(lastDump(asked))),
};

/** As a backup was written before the description had its present form. */
function describedBefore(asked: Copying): string {
  const said = ordinaryDump(asked);
  const { database } = dumpContentsFrom(said);
  const script = `U="$POSTGRES_USER"; export PGPASSWORD="$POSTGRES_PASSWORD"\n${DESCRIBED_BEFORE}\ndescribe_database "$1" > /store/roles`;
  must(
    inside(asked.from.container, ['bash', '-ec', script, 'x', database], {
      env: signsIn(asked),
    }),
  );
  return said;
}

/** A backup back into a server of the same installation, as a person asks for it. */
export function restored(
  asked: Omit<Copying, 'job'>,
  { before = false } = {},
): ReturnType<typeof inside> & { dumped: string } {
  const all = asked as Copying;
  const dumped = (before ? describedBefore : ordinaryDump)(all);
  const hasDescription = carried(all).includes('roles');
  const { container, port, user } = asked.to;
  const family = familyIn(asked);
  put(
    container,
    '/flui',
    sooner({
      rclone: RCLONE,
      fetch: fetchScript(loadFetches(family, hasDescription)),
      main: `exec bash /flui/load`,
      load: loadScript(family, hasDescription),
    }),
  );
  put(container, '/pipe', {});
  put(container, '/ended', {});
  const ran = inside(container, ['bash', '-c', bothSides(asked)], {
    ...runsAs(asked),
    env: {
      ...signsIn({ ...all, from: asked.to }),
      FLUI_DB_PORT: `${port}`,
      POSTGRES_USER: user,
      ...REMOTES,
    },
  });
  return { ...ran, dumped };
}

/** `from a backup`, of one of those. */
export const fromBefore = (asked: Copying) =>
  loaded(asked, dumpContentsFrom(describedBefore(asked)));

/** `from a backup`, of one that does not say who its things run as. */
export const fromUntold = (asked: Copying) => {
  const said = dumpContentsFrom(ordinaryDump(asked));
  return loaded(
    asked,
    said,
    carried(asked).filter((name) => name !== 'roles'),
  );
};

/** What the original answers before anything of it is copied. */
export const lookedAt = (asked: Copying) =>
  inside(
    asked.from.container,
    [
      'bash',
      '-c',
      lookScript(familyIn(asked)).replaceAll('3306', `${asked.from.port}`),
    ],
    { ...runsAs(asked), env: signsIn(asked) },
  );

/** One of the steps a stack asks for on the copy, as its job runs it. */
export function step(at: Server, files: StepFiles) {
  put(at.container, '/flui', files);
  return inside(at.container, ['bash', '/flui/main'], {
    env: signsIn({ from: at, declared: at.database } as Copying),
  });
}
