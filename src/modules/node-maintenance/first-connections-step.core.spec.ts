import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FIRST_CONNECTIONS_STEP } from './first-connections-step.core';
import { nodeBaselineScript } from './node-maintenance.scripts';

function node(dir: string, accepts = true) {
  const stubs = join(dir, 'bin');
  mkdirSync(stubs, { recursive: true });
  const calls = join(dir, 'calls.log');
  writeFileSync(calls, '');
  for (const [name, code] of [
    ['sysctl', accepts ? 0 : 255],
    ['modprobe', 0],
  ] as const) {
    writeFileSync(
      join(stubs, name),
      `#!/bin/sh\necho "${name} $*" >> "${calls}"\nexit ${code}\n`,
    );
    chmodSync(join(stubs, name), 0o755);
  }
  const script = join(dir, 'step.sh');
  writeFileSync(
    script,
    `set -u\nlog() { echo "$*"; }\n${FIRST_CONNECTIONS_STEP}`,
  );
  const files = { module: join(dir, 'module'), sysctl: join(dir, 'sysctl') };
  return {
    run: () =>
      execFileSync('sh', [script], {
        env: {
          ...process.env,
          PATH: `${stubs}:${process.env.PATH}`,
          FLUI_CT_MODULE: files.module,
          FLUI_CT_SYSCTL: files.sysctl,
        },
      }).toString(),
    module: () => readFileSync(files.module, 'utf8'),
    sysctl: () => readFileSync(files.sysctl, 'utf8'),
    calls: () => readFileSync(calls, 'utf8'),
  };
}

describe('the step that lets apps find their services after a restart', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'flui-connections-step-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('applies now and at every start, where the setting exists only with its module', () => {
    const server = node(dir);

    expect(server.run()).toContain('reach their services sooner');
    expect(server.module()).toBe('nf_conntrack\n');
    expect(server.sysctl()).toBe(
      'net.netfilter.nf_conntrack_tcp_timeout_syn_sent = 5\n',
    );
  });

  it('changes nothing on the second run', () => {
    const server = node(dir);
    server.run();
    const before = server.calls();

    expect(server.run()).toBe('');
    expect(server.calls()).toBe(before);
  });

  it('waits for the next restart where the kernel does not take it now', () => {
    expect(node(dir, false).run()).toContain('at the next restart');
  });

  it('is part of what every server is brought to', () => {
    expect(nodeBaselineScript()).toContain(FIRST_CONNECTIONS_STEP);
  });
});
