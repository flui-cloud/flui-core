import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DumpFamily } from './logical-dump.util';
import { runLoad } from '../testing/load-run';
import { renderLoadJob } from './logical-load.util';

const { MARIADB, POSTGRES } = DumpFamily;

const job = (family: DumpFamily, hasDescription = true) =>
  renderLoadJob({
    jobName: 'load',
    namespace: 'apps',
    appId: 'app-1',
    image: 'postgres:17',
    rcloneImage: 'rclone:1',
    secretName: 'storage-keys',
    family,
    hasDescription,
    host: 'db-svc',
    port: 5432,
    env: [{ name: 'POSTGRES_USER', value: 'shop' }],
    envFrom: [{ secretRef: { name: 'db-secret' } }],
    imagePullSecrets: [],
    tolerations: [],
    timeoutSeconds: 60,
  }) as any;

describe('the load of a dump', () => {
  it.each([POSTGRES, MARIADB])(
    'is loaded by a container that has no key of the storage (%#)',
    (family) => {
      const { spec } = job(family).spec.template;
      const [load, fetch] = spec.containers;
      expect(JSON.stringify(load)).not.toMatch(/storage-keys|rclone|REMOTE/);
      expect(JSON.stringify(fetch)).not.toMatch(/db-secret|db-svc|FLUI_DB_/);
      expect(spec.shareProcessNamespace).toBe(false);
      expect(spec.initContainers).toBeUndefined();
      // Neither can write what the other one goes by.
      const readOnly = (of: any) =>
        of.volumeMounts.filter((m: any) => m.readOnly).map((m: any) => m.name);
      expect(readOnly(load)).toEqual(['pipe']);
      expect(readOnly(fetch)).toEqual(['ended']);
    },
  );

  it('is never given to a client that runs its commands on this side', () => {
    const script = (family: DumpFamily) =>
      job(family).spec.template.spec.containers[0].command.at(-1) as string;
    expect(script(MARIADB)).toContain('--binary-mode --local-infile=0');
    expect(script(POSTGRES)).toContain('pg_restore');
    expect(script(POSTGRES)).not.toMatch(/psql[^\n]*< *\/pipe/);
    expect(script(POSTGRES)).not.toMatch(/\|[^|\n]*psql/);
  });

  it.each([POSTGRES, MARIADB])(
    'ends at once when whoever reads the storage could not even begin (%#)',
    (family) => {
      const bin = mkdtempSync(join(tmpdir(), 'flui-load-bin-'));
      for (const tool of ['rclone', 'pg_restore', 'psql', 'mariadb']) {
        writeFileSync(join(bin, tool), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
      }
      const { status } = runLoad(family, {
        PATH: `${bin}:${process.env.PATH}`,
        POSTGRES_USER: 'shop',
        MARIADB_DATABASE: 'shop',
        MARIADB_ROOT_PASSWORD: 'pw',
        FLUI_DB_HOST: 'db',
        FLUI_DB_PORT: '1',
        FLUI_REMOTE: 'flui_crypt:b/one',
        FLUI_CRYPT_PASSWORD: 'unreadable',
      });
      rmSync(bin, { recursive: true });
      expect(status).toBe(1);
    },
  );
});
