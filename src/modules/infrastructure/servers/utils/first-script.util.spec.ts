import { execFileSync } from 'node:child_process';
import { gunzipSync } from 'node:zlib';
import {
  BOOT_SCRIPT,
  startInstall,
} from '../../clusters/utils/node-install.util';
import { firstScriptInput } from './first-script.util';

describe('the first script of a server, over SSH', () => {
  const script = `#!/bin/bash\necho "it's $HOME" \\\n  'two  words'\n`;
  const input = firstScriptInput(script);

  it('arrives as it was written', () => {
    const [, packed] = /echo '([^']+)' \| base64/.exec(input)!;
    expect(gunzipSync(Buffer.from(packed, 'base64')).toString()).toBe(script);
    expect(input).toContain(`mv ${BOOT_SCRIPT}.new ${BOOT_SCRIPT}`);
  });

  it('starts once, after the system has come up', () => {
    const order = [
      'cloud-init status --wait',
      'flock 9',
      'if [ ! -e',
      startInstall(),
      'touch ',
    ].map((text) => input.indexOf(text));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(order).not.toContain(-1);
  });

  it('runs whole or not at all', () => {
    execFileSync('bash', ['-n'], { input });
    const half = input.slice(0, input.indexOf(startInstall()));
    expect(() =>
      execFileSync('bash', ['-n'], { input: half, stdio: 'pipe' }),
    ).toThrow();
  });
});
