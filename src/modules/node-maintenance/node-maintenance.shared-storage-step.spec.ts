import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SHARED_STORAGE_STEP } from './node-maintenance.scripts';

const EXPORTED = '/var/lib/flui/storage 10.10.1.0/24(rw,async)\n';

function runStep(dir: string, node: { exports: string; running: boolean }) {
  const stubs = join(dir, 'bin');
  mkdirSync(stubs, { recursive: true });
  const calls = join(dir, 'systemctl.log');
  writeFileSync(
    join(stubs, 'systemctl'),
    `#!/bin/sh\necho "$*" >> "${calls}"\n[ "$1" = is-active ] && exit ${node.running ? 0 : 3}\nexit 0\n`,
  );
  chmodSync(join(stubs, 'systemctl'), 0o755);
  const exportsFile = join(dir, 'exports');
  writeFileSync(exportsFile, node.exports);
  const dropin = join(dir, 'nfs-server.service.d', '10-flui-restart.conf');
  const script = join(dir, 'step.sh');
  writeFileSync(script, `log() { echo "$*"; }\n${SHARED_STORAGE_STEP}`);
  const run = () =>
    execFileSync('sh', [script], {
      env: {
        ...process.env,
        PATH: `${stubs}:${process.env.PATH}`,
        FLUI_EXPORTS: exportsFile,
        FLUI_NFS_DROPIN: dropin,
      },
    }).toString();
  return {
    run,
    dropin: () => (existsSync(dropin) ? readFileSync(dropin, 'utf8') : null),
    calls: () => (existsSync(calls) ? readFileSync(calls, 'utf8') : ''),
  };
}

describe('the step that keeps the shared storage running', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'flui-nfs-step-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('starts it again when it was left stopped, and from then on by itself', () => {
    const node = runStep(dir, { exports: EXPORTED, running: false });

    expect(node.run()).toContain('was stopped and is running again');

    expect(node.calls()).toContain('start nfs-server');
    expect(node.dropin()).toBe(
      '[Unit]\nStartLimitIntervalSec=0\n[Service]\nRestart=on-failure\nRestartSec=30\n',
    );
  });

  it('changes nothing on the second run', () => {
    const node = runStep(dir, { exports: EXPORTED, running: true });
    node.run();

    expect(node.run()).toBe('');
    expect(node.calls().match(/daemon-reload/g)).toHaveLength(1);
    expect(node.calls()).not.toContain('start nfs-server');
  });

  it('leaves alone a node that shares nothing for Flui', () => {
    const node = runStep(dir, { exports: '/srv *(ro)\n', running: false });
    node.run();

    expect(node.calls()).toBe('');
    expect(node.dropin()).toBeNull();
  });
});
