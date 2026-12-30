import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DumpFamilySpec } from '../services/logical-dump.util';
import {
  Fetch,
  fetchScript,
  loadFetches,
  loadScript,
} from '../services/logical-load.util';

/**
 * What the two containers of a load run, side by side and with the same tools.
 * `status` is that of the one that loads, as the job sees it: 1 also when only
 * the other one failed.
 */
export function runPiped(
  load: string,
  fetches: Fetch[],
  env: Record<string, string>,
) {
  const dir = mkdtempSync(join(tmpdir(), 'flui-load-'));
  const here = (script: string) =>
    script
      .replaceAll('/pipe', join(dir, 'pipe'))
      .replaceAll('/ended', join(dir, 'ended'))
      .replaceAll('sleep 1\n', 'sleep 0.05\n')
      .replaceAll('sleep 1;', 'sleep 0.05;')
      .replaceAll('sleep 2\n', 'sleep 0.1\n')
      .replaceAll('sleep 3\n', 'sleep 0.8\n')
      // The sed of a Mac does not read this expression the way the image's does.
      .replace(/sed '1\{[^']+'/, 'cat');
  const { status, stdout, stderr } = spawnSync(
    'bash',
    [
      '-c',
      `mkdir "$DIR/pipe" "$DIR/ended"
sh -c "$FETCH" 2> "$DIR/fetch" & F=$!
bash -c "$LOAD"; L=$?
wait $F; F=$?
if [ "$L" -eq 0 ] && [ "$F" -ne 0 ]; then exit 1; fi
exit $L`,
    ],
    {
      encoding: 'utf8',
      timeout: 30_000,
      env: {
        ...env,
        DIR: dir,
        FETCH: here(fetchScript(fetches)),
        LOAD: here(load),
      },
    },
  );
  const fetched = readFileSync(join(dir, 'fetch'), 'utf8');
  rmSync(dir, { recursive: true });
  return { status, stdout, stderr, fetched };
}

export const runLoad = (family: DumpFamilySpec, env: Record<string, string>) =>
  runPiped(
    loadScript(family, !!env.FLUI_REMOTE_DATABASE),
    loadFetches(family, !!env.FLUI_REMOTE_DATABASE),
    env,
  );
