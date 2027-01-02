import { spawnSync } from 'node:child_process';
import {
  MOVE_SCRIPT,
  dropScript,
  startScript,
} from './platform-databases.scripts';

const parses = (script: string) =>
  spawnSync('sh', ['-n'], { input: script, encoding: 'utf8' });

const VOLUME = 'pvc-2f49f7b2-5f58-4259-b590-7a68a9d64070';

describe('the scripts that move the databases of Flui', () => {
  it('are valid shell', () => {
    for (const script of [
      MOVE_SCRIPT,
      startScript(new Date()),
      dropScript([VOLUME]),
    ]) {
      expect(parses(script).stderr).toBe('');
    }
  });

  it('carries the whole move inside the one that starts it', () => {
    const packed = /echo '([A-Za-z0-9+/=]{200,})'/.exec(
      startScript(new Date()),
    )?.[1];
    expect(Buffer.from(packed ?? '', 'base64').toString('utf8')).toBe(
      MOVE_SCRIPT,
    );
  });

  it('keeps K3s from making the claims again until the end', () => {
    const at = (text: string) => MOVE_SCRIPT.indexOf(text);
    expect(at('each skip ||')).toBeGreaterThan(-1);
    expect(at('each skip ||')).toBeLessThan(at('each stopped || back'));
  });

  it('puts everything back on any step, until the data was found on the new disk', () => {
    const steps = MOVE_SCRIPT.slice(MOVE_SCRIPT.indexOf('step stopping'));
    for (const line of steps.split('\n').filter((l) => l.startsWith('each '))) {
      if (line === 'each started') continue;
      expect(line).toContain('|| back ');
    }
    expect(steps.indexOf('did not find the same data')).toBeLessThan(
      steps.indexOf('step moved'),
    );
  });

  it('going back, keeps the original and the copy until the data was found', () => {
    const back = MOVE_SCRIPT.slice(MOVE_SCRIPT.indexOf('\nback() {'));
    expect(back.indexOf('each drop_copy')).toBeGreaterThan(
      back.indexOf('same_as_before'),
    );
    const again = /\nold_again\(\) \{([\s\S]*?)\n\}/.exec(MOVE_SCRIPT)?.[1];
    expect(again).toContain('kept "$old" && claim_gone');
    expect(again).not.toMatch(/rm -rf|delete pv|policy=/);
  });

  it('does not take a claim on its way out for one that holds its volume', () => {
    expect(MOVE_SCRIPT).toContain('{.metadata.deletionTimestamp}|');
  });

  it('refuses to delete anything that is not a volume', () => {
    expect(() => dropScript(['pvc-a; rm -rf /'])).toThrow('Refusing');
  });
});
