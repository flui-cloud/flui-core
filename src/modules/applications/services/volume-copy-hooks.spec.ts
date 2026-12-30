import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hookForEngine } from './volume-copy-hooks';

/** Answers as the server does while it sends its data to somebody, which is a save that leaves no file. */
const CLI = `#!/bin/sh
cd "$(dirname "$0")"
case "$*" in
  *BGSAVE*)
    if [ -s sending ]; then echo "ERR Background save already in progress"; exit 0; fi
    echo $(($(cat saved) + 1)) > saved
    cat takes > sending
    echo "Background saving started" ;;
  *INFO*)
    echo "rdb_bgsave_in_progress:$(if [ -s sending ]; then echo 1; else echo 0; fi)"
    echo "rdb_last_bgsave_status:ok"
    echo "rdb_last_save_time:$(cat saved)" ;;
esac
`;
/** Time goes by only while the script waits. */
const SLEEP = `#!/bin/sh
cd "$(dirname "$0")"
echo . >> waited
LEFT=$(($(cat sending) - 1))
if [ "$LEFT" -gt 0 ]; then echo "$LEFT" > sending; else : > sending; fi
`;

describe('the save before a volume of Redis is copied', () => {
  let folder: string;
  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'volume-hook-'));
    writeFileSync(join(folder, 'saved'), '100');
    writeFileSync(join(folder, 'takes'), '');
    writeFileSync(join(folder, 'waited'), '');
    for (const [name, script] of [
      ['redis-cli', CLI],
      ['sleep', SLEEP],
    ]) {
      writeFileSync(join(folder, name), script);
      chmodSync(join(folder, name), 0o755);
    }
  });
  afterEach(() => rmSync(folder, { recursive: true, force: true }));

  const save = () =>
    spawnSync('sh', ['-c', hookForEngine('redis').script], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${folder}:${process.env.PATH}` },
    });
  const waited = () =>
    readFileSync(join(folder, 'waited'), 'utf8').split('\n').length - 1;

  it.each([
    ['at once', ''],
    ['after its data was sent to somebody else', '3'],
  ])('leaves a fresh file %s', (_when, sending) => {
    writeFileSync(join(folder, 'sending'), sending);
    const { stdout, stderr, status } = save();
    expect({ status, stderr }).toEqual({ status: 0, stderr: '' });
    expect(stdout).toContain('FLUI_HOOK_OK');
  });

  it.each([
    ['is never accepted', '1000', '', 'was not accepted within 120 seconds'],
    ['does not end', '70', '1000', 'did not end within 120 seconds'],
  ])('fails and says so when it %s, after two minutes in all', (...given) => {
    const [, sending, takes, why] = given;
    writeFileSync(join(folder, 'sending'), sending);
    writeFileSync(join(folder, 'takes'), takes);
    const { stdout, stderr, status } = save();
    expect(status).not.toBe(0);
    expect(stderr).toContain(why);
    expect(stdout).not.toContain('FLUI_HOOK_OK');
    expect(waited()).toBe(120);
  });
});
