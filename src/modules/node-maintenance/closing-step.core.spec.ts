import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { load } from 'js-yaml';
import { CLOSING_STEP } from './closing-step.core';
import { nodeBaselineScript } from './node-maintenance.scripts';

const seconds = (text: string) => Number(/(\d+)s?$/.exec(text.trim())?.[1]);

describe('the step that closes the apps before their server', () => {
  let root: string;

  const run = () =>
    execFileSync(
      'sh',
      [
        '-c',
        `set -u\nlog() { echo "$*"; }\nsystemctl() { :; }\n${CLOSING_STEP}`,
      ],
      { env: { ...process.env, FLUI_CLOSING_ROOT: root } },
    ).toString();
  const read = (path: string) => readFileSync(join(root, path), 'utf8');

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'flui-closing-step-'));
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('gives the apps their time, inside what the system and the provider allow', () => {
    expect(run()).toContain('apps close before their server');
    const kubelet = load(
      read('var/lib/rancher/k3s/agent/etc/kubelet.conf.d/20-flui-closing.conf'),
    ) as Record<string, string>;
    const apps = seconds(kubelet.shutdownGracePeriod);
    const allowed = seconds(
      read('etc/systemd/logind.conf.d/zz-flui-closing.conf'),
    );
    const logs = seconds(
      read('etc/systemd/system/vector.service.d/flui-closing.conf'),
    );
    expect(kubelet.kind).toBe('KubeletConfiguration');
    expect(allowed).toBeGreaterThan(apps);
    expect(apps + logs).toBeLessThan(60);
  });

  it('writes it once, and is part of what every server gets', () => {
    run();
    expect(run()).toBe('');
    expect(nodeBaselineScript()).toContain(CLOSING_STEP);
  });
});
