jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jose', () => ({}));

import { familyOf } from '../step-scripts.core';
import { runCopyScript } from '../../testing/copy-script-run';
import { CopyJob, copyEnv, copyFiles, whyNotCopied } from './copy-scripts.core';
import { wireRealCopy } from '../../testing/wire-copies';
import { RealCopyService } from './real-copy.service';
import { codedWords } from '../../testing/copy-note-words';

const SAID = [
  'PROBED',
  'FLUI_COPY_DATABASE=shop',
  'FLUI_COPY_TABLES=3',
  'FLUI_COPY_BYTES=9000',
  'FLUI_COPY_MAJOR=17',
].join('\n');
/** What the primary answers to whoever comes from the network without a password. */
const WITHOUT_PASSWORD =
  'PROBED\npsql: error: connection to server at "127.0.0.1", port 5432 failed: FATAL:  password authentication failed for user "postgres"';

const pod = (role: string) => ({
  metadata: { labels: { 'cnpg.io/instanceRole': role } },
  status: { phase: 'Running' },
  spec: { containers: [{ name: 'postgres', image: 'cnpg' }], nodeName: role },
});
const SINGLE = {
  metadata: { labels: {} },
  status: { phase: 'Running' },
  spec: { containers: [{ name: 'orders-db', image: 'single' }] },
};
const KEPT = {
  spec: {
    template: { spec: { containers: [{ name: 'orders-db', env: [] }] } },
  },
};
const world = (
  state: string | null,
  { held = false, kept = async (): Promise<unknown> => KEPT } = {},
) => {
  const ran: string[] = [];
  const asked: string[] = [];
  const k8s = {
    listResourcesByLabel: async (
      _k: string,
      kind: string,
      _space: string,
      selector: string,
    ) =>
      kind === 'Pod'
        ? selector.includes('!cnpg.io/cluster')
          ? [SINGLE]
          : [pod('replica'), pod('primary')]
        : [
            {
              metadata: { name: 'orders-db-ha-r' },
              spec: { ports: [{ port: 5432 }] },
            },
            {
              metadata: { name: 'orders-db-svc' },
              spec: { ports: [{ port: 5432 }] },
            },
          ],
    readObject: kept,
    execInPod: async (
      _k: string,
      _space: string,
      pods: string,
      container: string,
      command: string[],
    ) => {
      const [, coded] = /echo (\S+) \| base64 -d/.exec(command.join(' '));
      const script = Buffer.from(coded, 'base64').toString();
      ran.push(script);
      asked.push(`${pods} ${container}`);
      if (container === 'orders-db') {
        return held && script.includes('SHOW default_transaction_read_only')
          ? 'PROBED\nFLUI_COPY_REFUSED=held'
          : SAID;
      }
      return /FLUI_DB_HOST='\/controller\/run'/.test(script) &&
        /POSTGRES_USER='postgres'/.test(script)
        ? SAID
        : WITHOUT_PASSWORD;
    },
  };
  const copies = wireRealCopy(
    k8s as never,
    { decrypt: (v: string) => v } as never,
    {} as never,
    {} as never,
    {} as never,
  );
  const app = {
    id: 'a1',
    slug: 'orders-db',
    k8sNamespace: 'shop',
    port: 5432,
    imageRef: 'ghcr.io/flui-cloud/flui-postgres:17',
    labels: { 'flui.cloud/db-engine': 'postgres' },
    volumes: [{}],
    databaseHa: state && { engine: 'cnpg', cluster: 'orders-db-ha', state },
    env: [
      { name: 'POSTGRES_USER', value: 'shop' },
      { name: 'POSTGRES_DB', value: "sh'op" },
      { name: 'POSTGRES_PASSWORD', value: 'hunter22', secret: true },
    ],
  };
  return {
    ran,
    asked,
    copies,
    app,
    look: () =>
      copies.look('kc', app as never, 'postgres', {
        components: [],
        installs: [],
      }),
  };
};

describe('a highly available PostgreSQL as the original of a copy', () => {
  it('is looked at from inside its primary, which has no variables of the application', async () => {
    const { look, ran } = world('active');
    const { database, noted } = await look();
    expect(database).toBe('shop');
    expect(ran[0]).toContain(`POSTGRES_DB='sh'\\''op'`);
    expect(ran[0]).not.toContain('hunter22');
    expect(codedWords(noted).join('\n')).toMatch(
      /takes the writes.*at most 30 minutes/,
    );
    expect(codedWords(noted).join('\n')).toMatch(/No write waits for the copy/);
    expect(codedWords(noted).join('\n')).toMatch(/another server takes over/);
  });

  it('is not read while it moves, as either side may have the data', async () => {
    const { look, ran } = world('copying');
    await expect(look()).rejects.toThrow('high availability');
    expect(ran).toEqual([]);
  });

  it('is read from its single server when the move failed and that one serves', async () => {
    const { look, asked, ran } = world('failed');
    const { database, noted } = await look();
    expect(database).toBe('shop');
    expect(noted).toBeUndefined();
    expect(asked).toEqual(['flui-app-id=a1,!cnpg.io/cluster orders-db']);
    expect(ran[0]).toContain('FLUI_DB_HOST=127.0.0.1');
  });

  it('is not read when the move failed with its writes held', async () => {
    const { look } = world('failed', { held: true });
    await expect(look()).rejects.toThrow(/writes.*held/);
  });

  it.each([
    [
      'cannot be read',
      async () => {
        throw new Error('etcdserver: request timed out');
      },
    ],
    ['is not there', async () => null],
  ])(
    'is asked for again when what it is signed in to with %s',
    async (_what, kept) => {
      const { look, ran } = world('active', { kept });
      await expect(look()).rejects.toThrow(/sign in to.*[Aa]sk again/);
      expect(ran).toEqual([]);
    },
  );

  it('is told from any other end when its server changed meanwhile', () => {
    const cut =
      'FLUI_COPY_DATABASE=shop\nserver closed the connection\nconnection to server';
    expect(whyNotCopied(cut, '')).toContain('stopped answering');
    for (const more of ['', '\nFLUI_COPY_GAVE_WAY=unseen']) {
      expect(whyNotCopied(`${cut}${more}\nFLUI_COPY_MOVED=yes`, '')).toMatch(
        /server of the original changed.*nothing of it was kept/,
      );
    }
    const { copy } = copyFiles(familyOf('postgres'), {
      id: 'x',
      mostBytes: 1,
      into: {
        host: 'h',
        port: 1,
        user: 'u',
        database: 'd',
        password: 'p',
      },
    });
    expect(copy).toContain('FLUI_COPY_MOVED');
  });

  const JOB: CopyJob = {
    id: 'x',
    mostBytes: 1000,
    into: { host: 'h', port: 1, user: 'shop', database: 'shop', password: 'p' },
  };
  const run = (more: Partial<CopyJob>, servers: string[], held?: string) => {
    const job = { ...JOB, ...more };
    return runCopyScript(
      copyFiles(familyOf('postgres'), job),
      servers,
      copyEnv(job, { host: 'db', port: 5432 }),
      held,
    );
  };
  const PRIMARY = { ha: true, from: 'primary' as const };

  it('is copied when the same server that takes the writes answers all along', () => {
    const { status, said } = run(PRIMARY, ['f 10.0.0.1 noon']);
    expect(said).toContain('FLUI_COPY_DONE=yes');
    expect(status).toBe(0);
  });

  it('is not read from one that follows another', () => {
    const { status, said, dumped } = run(PRIMARY, ['t 10.0.0.2 noon']);
    expect(status).not.toBe(0);
    expect(dumped).toBe(false);
    expect(whyNotCopied(said, '')).toMatch(/does not take the writes/);
  });

  it('is not said to be copied when another answers at the end, however short it was', () => {
    const { status, said } = run(PRIMARY, ['f 10.0.0.1 noon', 'f 10.0.0.2 1']);
    expect(status).toBe(1);
    expect(said).not.toContain('FLUI_COPY_DONE');
    expect(whyNotCopied(said, '')).toContain('server of the original changed');
  });

  it('asks none of it of a single one, whose data is whole once it was read', () => {
    const { status, said, asked } = run({}, ['10.0.0.1 noon', '10.0.0.1 one']);
    expect(status).toBe(0);
    expect(said).toContain('FLUI_COPY_DONE=yes');
    expect(asked).not.toMatch(/pg_is_in_recovery|SHOW default/);
  });

  it('is read from its single server only while that takes writes', () => {
    const single = { ha: true, from: 'single' as const };
    expect(run(single, ['10.0.0.1 noon']).status).toBe(0);
    const held = run(single, ['10.0.0.1 noon'], 'on');
    expect(held.dumped).toBe(false);
    expect(whyNotCopied(held.said, '')).toMatch(/writes.*held/);
  });

  const gone = (more: Partial<CopyJob>) =>
    /FOR r IN[^\n]*/.exec(run(more, ['f 10.0.0.1 noon']).asked)?.[0] ?? '';

  it('leaves behind those its servers follow each other with, once nothing needs them', () => {
    const { asked } = run(PRIMARY, ['f 10.0.0.1 noon']);
    // What they own, which nobody expects, stays.
    expect(asked).toMatch(
      /'streaming_replica', 'flui_ha_repl'[^]*REASSIGN OWNED BY %I[^]*DROP OWNED BY %I[^]*DROP ROLE %I/,
    );
  });

  it('leaves behind the superuser made for them, but never whoever the copy or the application is', () => {
    expect(gone(PRIMARY)).toMatch(
      /'postgres'.*oid <> 10.*rolname <> current_user/,
    );
    const own = { database: 'mine', role: 'postgres', password: 'x' };
    expect(gone({ ...PRIMARY, own })).not.toContain("'postgres'");
    // Of an original that never had several servers it is somebody's.
    expect(gone({})).not.toContain("'postgres'");
  });
});
