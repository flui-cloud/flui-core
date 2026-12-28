import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StepFiles } from '../data/step-scripts.core';

const PSQL = `#!/bin/bash
SQL=""
while [ $# -gt 0 ]; do if [ "$1" = -c ]; then SQL="$2"; fi; shift; done
if [ -z "$SQL" ]; then SQL=$(cat); fi
printf '%s\\n' "$SQL" >> "$DIR/asked"
case "$SQL" in
  "SELECT CASE WHEN"*) echo 0 ;;
  "SHOW default_transaction_read_only") if [ -z "$PGOPTIONS" ]; then echo "$HELD"; else echo on; fi ;;
  *pg_postmaster_start_time*)
    N=$(cat "$DIR/turn" 2> /dev/null || echo 1); echo $((N + 1)) > "$DIR/turn"
    { sed -n "\${N}p" "$DIR/servers"; tail -n 1 "$DIR/servers"; } | head -n 1 ;;
  *server_version_num*) echo 17 ;;
  *is_superuser*) echo on ;;
  *"FROM pg_class c"*) echo 3 ;;
  *"FROM pg_database WHERE datallowconn"*) echo shop ;;
  *pg_database_size*) echo 10 ;;
  *pg_user_mappings*) echo 0 ;;
esac
`;

/**
 * The script of the job that copies a PostgreSQL, run whole with clients that
 * answer by themselves. `servers`: who answers each time it is asked, the last
 * one from then on.
 */
export function runCopyScript(
  files: StepFiles,
  servers: string[],
  env: Record<string, string>,
  held = 'off',
) {
  const dir = mkdtempSync(join(tmpdir(), 'flui-copy-'));
  const put = (name: string, text: string) =>
    writeFileSync(join(dir, name), text, { mode: 0o755 });
  for (const [name, text] of Object.entries(files)) {
    put(name, String(text).replaceAll('/flui/', `${dir}/`));
  }
  put('servers', `${servers.join('\n')}\n`);
  put('psql', PSQL);
  put('pg_dump', '#!/bin/bash\necho read >> "$DIR/dumped"\necho data\n');
  put('pg_restore', '#!/bin/bash\ncat > /dev/null\n');
  const { status } = spawnSync(
    'bash',
    ['-c', `exec bash "$DIR/copy" > "$DIR/said" 2>&1`],
    {
      stdio: 'ignore',
      timeout: 20_000,
      env: {
        ...env,
        DIR: dir,
        HELD: held,
        // Old shells have none, and it must be nobody's there.
        BASHPID: '999999',
        PATH: `${dir}:${process.env.PATH}`,
        POSTGRES_USER: 'shop',
      },
    },
  );
  const read = (name: string) =>
    existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8') : '';
  const ran = {
    status,
    said: read('said'),
    asked: read('asked'),
    dumped: !!read('dumped'),
  };
  rmSync(dir, { recursive: true });
  return ran;
}
