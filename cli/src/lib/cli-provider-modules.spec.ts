import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installationIn } from './cli-provider-modules';

describe('the name of an installation', () => {
  let profile: string;

  beforeEach(async () => {
    profile = await mkdtemp(join(tmpdir(), 'flui-profile-'));
  });
  afterEach(() => rm(profile, { recursive: true, force: true }));

  it('is one, even when two commands ask at once', async () => {
    const names = await Promise.all(
      Array.from({ length: 8 }, () => installationIn(profile)),
    );
    expect(new Set(names).size).toBe(1);
    expect(names[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(await installationIn(profile)).toBe(names[0]);
    expect(await readdir(profile)).toEqual(['installation']);
  });

  it('stays the one already written', async () => {
    await writeFile(join(profile, 'installation'), 'given-by-hand\n');
    expect(await installationIn(profile)).toBe('given-by-hand');
  });
});
