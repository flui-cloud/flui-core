import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildFluiAccessScript,
  fluiAccessBootBlock,
  fluiAccessSources,
  renderFluiAccessJail,
} from './flui-access';

describe('the addresses Flui reaches a node from', () => {
  it('are every control node by public, private and Flui-network address', () => {
    expect(
      fluiAccessSources(
        {
          masterIpAddress: '198.51.100.7',
          masterPrivateIp: '10.0.0.2',
          nodes: [
            { ipAddress: '198.51.100.7', privateIp: '10.0.0.2' },
            { ipAddress: '198.51.100.8', privateIp: '10.0.0.3' },
          ],
        },
        ['10.250.0.1', '10.250.0.2'],
      ),
    ).toEqual([
      '10.0.0.2',
      '10.0.0.3',
      '10.250.0.1',
      '10.250.0.2',
      '198.51.100.7',
      '198.51.100.8',
    ]);
  });

  it('name the host of a control on the person’s own server', () => {
    expect(
      fluiAccessSources({ metadata: { byos: { host: '203.0.113.4' } } }),
    ).toEqual(['203.0.113.4']);
  });

  it('are none without a control, and drop what is not an address', () => {
    expect(fluiAccessSources(null)).toEqual([]);
    expect(
      fluiAccessSources({ masterIpAddress: 'not an ip', nodes: [{}] }),
    ).toEqual([]);
  });
});

describe('the jail that keeps them out of the bans', () => {
  it('names them for every jail and for sshd', () => {
    const jail = renderFluiAccessJail(['10.250.0.1', '198.51.100.7']);
    expect(jail).toContain(
      '[DEFAULT]\nignoreip = 127.0.0.1/8 ::1 10.250.0.1 198.51.100.7',
    );
    expect(jail).toContain(
      '[sshd]\nignoreip = 127.0.0.1/8 ::1 10.250.0.1 198.51.100.7',
    );
  });

  it('is left out of the boot script when there is no control to name', () => {
    expect(fluiAccessBootBlock([])).toBe('');
    expect(fluiAccessBootBlock(['10.250.0.1'])).toContain(
      '/etc/fail2ban/jail.d/flui-trusted.local',
    );
  });
});

describe('the script that keeps a running node current', () => {
  const run = (script: string, root: string) => {
    const scoped = script.replaceAll('/etc/fail2ban', `${root}/etc/fail2ban`);
    return spawnSync('bash', ['-c', scoped], {
      encoding: 'utf-8',
      env: { PATH: '/usr/bin:/bin' },
    });
  };

  it('writes the file once, and says so', () => {
    const root = mkdtempSync(join(tmpdir(), 'flui-access-'));
    mkdirSync(join(root, 'etc/fail2ban'), { recursive: true });
    const script = buildFluiAccessScript(['10.250.0.1']);

    const first = run(script, root);
    expect(first.stdout).toContain('FLUI_ACCESS_UPDATED');
    expect(
      readFileSync(
        join(root, 'etc/fail2ban/jail.d/flui-trusted.local'),
        'utf-8',
      ),
    ).toContain('ignoreip = 127.0.0.1/8 ::1 10.250.0.1');

    const second = run(script, root);
    expect(second.stdout).not.toContain('FLUI_ACCESS_UPDATED');
    expect(second.stdout).toContain('FLUI_ACCESS_OK');
  });

  it('replaces a file that names an old address', () => {
    const root = mkdtempSync(join(tmpdir(), 'flui-access-'));
    mkdirSync(join(root, 'etc/fail2ban/jail.d'), { recursive: true });
    writeFileSync(
      join(root, 'etc/fail2ban/jail.d/flui-trusted.local'),
      renderFluiAccessJail(['192.0.2.1']),
    );

    const out = run(buildFluiAccessScript(['10.250.0.1']), root);

    expect(out.stdout).toContain('FLUI_ACCESS_UPDATED');
    expect(
      readFileSync(
        join(root, 'etc/fail2ban/jail.d/flui-trusted.local'),
        'utf-8',
      ),
    ).not.toContain('192.0.2.1');
  });

  it('leaves a node without fail2ban alone', () => {
    const root = mkdtempSync(join(tmpdir(), 'flui-access-'));
    const out = run(buildFluiAccessScript(['10.250.0.1']), root);
    expect(out.stdout).toContain('FLUI_ACCESS_ABSENT');
    expect(out.stdout).toContain('FLUI_ACCESS_OK');
  });
});
