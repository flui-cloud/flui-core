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
import {
  GIVE_BACK_MARK,
  giveBackResultOf,
  ownServerGiveBackCommand,
  ownServerGiveBackScript,
} from './own-server-give-back';

describe('the give-back script on a server', () => {
  let dir: string;
  const at = (file: string) => join(dir, file);
  const put = (file: string, content: string, mode?: number) => {
    mkdirSync(join(at(file), '..'), { recursive: true });
    writeFileSync(at(file), content);
    if (mode) chmodSync(at(file), mode);
  };
  const read = (file: string) => readFileSync(at(file), 'utf8');
  const calls = () => (existsSync(at('calls')) ? read('calls') : '');
  const rooted = (text: string) =>
    text.replace(
      /(?<![\w.-])\/(etc|var|usr\/local|root|proc)\//g,
      `${dir}/$1/`,
    );
  const caLine = () => `TrustedUserCAKeys ${dir}/etc/ssh/trusted_user_ca_keys`;

  const fake = (name: string, body = '') =>
    put(
      `fakebin/${name}`,
      `#!/bin/sh\necho "${name} $*" >> "${at('calls')}"\n${body}\n`,
      0o755,
    );

  const run = (env: Record<string, string> = {}) => {
    writeFileSync(at('give-back.sh'), rooted(ownServerGiveBackScript()));
    return execFileSync('sh', [at('give-back.sh')], {
      encoding: 'utf8',
      env: { PATH: `${at('fakebin')}:/usr/bin:/bin`, ...env },
    });
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'flui-give-back-'));
    fake(
      'id',
      `if [ "$1" = -u ]; then echo "\${FAKE_UID:-0}"; exit 0; fi\n[ -f "${at('users')}/$1" ]`,
    );
    fake('sshd', 'exit "${FAKE_SSHD:-0}"');
    fake(
      'ip6tables',
      `[ -e "${at('rule-gone')}" ] && exit 1\ntouch "${at('rule-gone')}"`,
    );
    for (const name of [
      'systemctl',
      'ip',
      'nft',
      'umount',
      'losetup',
      'exportfs',
      'userdel',
      'fail2ban-client',
      'vgchange',
    ]) {
      fake(name);
    }
    put('etc/fstab', '');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const masterInstalled = () => {
    put(
      'usr/local/bin/k3s-uninstall.sh',
      `#!/bin/sh\nrm -rf "${at('var/lib/rancher/k3s')}"\necho uninstalled\n`,
      0o755,
    );
    put('var/lib/rancher/k3s/server/token', 'x');
    put('etc/rancher/node/password', 'p');
    put('etc/systemd/system/flui-node-status.timer', '');
    put('etc/systemd/system/vector.service', '');
    put('etc/wireguard/flui0.conf', '[Interface]\n');
    put('etc/wireguard/flui0.key', 'k');
    put('etc/wireguard/wg-mine.conf', '[Interface]\n');
    put('etc/cron.d/flui-wg-reresolve', '');
    put('usr/local/sbin/flui-wg-reresolve', '');
    put('usr/local/lib/flui/metadata-guard.sh', '');
    put('usr/local/lib/flui/server-isolation.sh', '');
    put('etc/systemd/system/flui-server-isolation.timer', '');
    put('etc/systemd/system/flui-server-isolation.service', '');
    put('etc/flui/flui-firewall.nft', 'table inet flui {}\n');
    put('var/lib/flui/local.img', '');
    put('var/lib/flui/storage/app/data', 'x');
    put(
      'etc/fstab',
      [
        '# /etc/fstab: static file system information.',
        'UUID=abc / ext4 defaults 0 1',
        `${dir}/var/lib/flui/local.img ${dir}/var/lib/flui/local xfs loop,nofail 0 0`,
        `UUID=def ${dir}/var/lib/flui/storage ext4 defaults,nofail 0 2`,
        '',
      ].join('\n'),
    );
    put(
      'etc/exports',
      `${dir}/var/lib/flui/storage 10.0.0.0/8(rw,sync,no_subtree_check)\n`,
    );
    put('etc/vector/vector.yaml', '');
    put('usr/local/bin/vector', '');
    put('usr/local/bin/node_exporter', '');
    put('usr/local/bin/helm', '');
    put('users/node_exporter', '');
    put('etc/systemd/resolved.conf.d/99-flui-dns.conf', '');
    put('etc/rancher/flui-resolv.conf', '');
    put('etc/apt/apt.conf.d/52flui-unattended-upgrades', '');
    put('etc/apt/apt.conf.d/99flui-archive', '');
    put('etc/apt/apt.conf.d/20auto-upgrades', 'APT::Periodic "1";\n');
    put('root/.kube/config', 'server: https://127.0.0.1:6443\n');
    put('var/log/flui-install.log', '');
    put('var/log/k3s-master-ready', '');
    put('var/log/syslog', 'mine\n');
    put('etc/fail2ban/jail.d/flui-trusted.local', '');
    put('etc/fail2ban/jail.local', '[sshd]\n');
    put(
      'etc/ssh/sshd_config',
      `Include /etc/ssh/sshd_config.d/*.conf\nPort 22\n${caLine()}\n`,
    );
    put('etc/ssh/trusted_user_ca_keys', 'ssh-ed25519 CAKEY\n');
    put('root/.ssh/authorized_keys', 'ssh-ed25519 MINE me@laptop\n');
  };

  it('takes off a master Flui installed and Flui’s way in last, and keeps what is the person’s', () => {
    masterInstalled();

    const out = run();

    expect(out).toContain(GIVE_BACK_MARK.done);
    expect(out).not.toContain(GIVE_BACK_MARK.keysOnlyKept);
    for (const gone of [
      'var/lib/rancher',
      'etc/systemd/system/flui-node-status.timer',
      'etc/systemd/system/flui-server-isolation.timer',
      'etc/systemd/system/flui-server-isolation.service',
      'etc/systemd/system/vector.service',
      'etc/wireguard/flui0.conf',
      'etc/wireguard/flui0.key',
      'etc/cron.d/flui-wg-reresolve',
      'usr/local/sbin/flui-wg-reresolve',
      'usr/local/lib/flui',
      'etc/flui',
      'var/lib/flui',
      'etc/vector',
      'usr/local/bin/vector',
      'usr/local/bin/helm',
      'etc/systemd/resolved.conf.d/99-flui-dns.conf',
      'etc/rancher',
      'etc/apt/apt.conf.d/52flui-unattended-upgrades',
      'etc/apt/apt.conf.d/99flui-archive',
      'root/.kube',
      'var/log/flui-install.log',
      'var/log/k3s-master-ready',
      'etc/fail2ban/jail.d/flui-trusted.local',
      'etc/ssh/trusted_user_ca_keys',
    ]) {
      expect([gone, existsSync(at(gone))]).toEqual([gone, false]);
    }
    for (const kept of [
      'etc/wireguard/wg-mine.conf',
      'etc/apt/apt.conf.d/20auto-upgrades',
      'var/log/syslog',
      'etc/fail2ban/jail.local',
      'root/.ssh/authorized_keys',
    ]) {
      expect([kept, existsSync(at(kept))]).toEqual([kept, true]);
    }
    expect(read('etc/fstab')).toBe(
      '# /etc/fstab: static file system information.\nUUID=abc / ext4 defaults 0 1\n',
    );
    expect(read('etc/exports')).toBe('');
    expect(read('etc/ssh/sshd_config')).toBe(
      'Include /etc/ssh/sshd_config.d/*.conf\nPort 22\n',
    );
    const log = calls();
    expect(log).toContain('nft delete table inet flui');
    expect(log).toContain('-t raw -D PREROUTING -i cni0 -j DROP');
    expect(log).toContain('systemctl disable --now wg-quick@flui0');
    expect(log).toContain('ip link delete flui0');
    expect(log).toContain('systemctl disable --now nfs-server');
    expect(log).not.toContain('exportfs');
    expect(log).not.toContain('cachefilesd');
    expect(log).toContain('userdel node_exporter');
    expect(log).toContain('fail2ban-client reload');
    expect(log).toContain('systemctl try-restart systemd-resolved');
    expect(log.indexOf('sshd -t')).toBeGreaterThan(
      log.indexOf('nft delete table inet flui'),
    );
    expect(log).toMatch(/systemctl reload ssh/);
  });

  it('on a worker, lets go of the master’s share and keeps the person’s own exports', () => {
    put(
      'usr/local/bin/k3s-agent-uninstall.sh',
      '#!/bin/sh\necho uninstalled\n',
      0o755,
    );
    put(
      'etc/fstab',
      `UUID=abc / ext4 defaults 0 1\n10.0.0.2:${dir}/var/lib/flui/storage ${dir}/var/lib/flui/storage nfs4 defaults,_netdev 0 0\n`,
    );
    put(
      'etc/exports',
      `/srv/mine *(ro)\n${dir}/var/lib/flui/storage 10.0.0.0/8(rw)\n`,
    );

    expect(run()).toContain(GIVE_BACK_MARK.done);
    expect(read('etc/fstab')).toBe('UUID=abc / ext4 defaults 0 1\n');
    expect(read('etc/exports')).toBe('/srv/mine *(ro)\n');
    expect(calls()).toContain('systemctl disable --now cachefilesd');
    expect(calls()).toContain('exportfs -ra');
    expect(calls()).not.toContain('nfs-server');
  });

  it('keeps Flui’s line when the server’s SSH refuses its configuration without it, and says so', () => {
    masterInstalled();

    const out = run({ FAKE_SSHD: '1' });

    expect(out).toContain(`${GIVE_BACK_MARK.incomplete} flui-access`);
    expect(read('etc/ssh/sshd_config')).toContain(caLine());
    expect(existsSync(at('etc/ssh/trusted_user_ca_keys'))).toBe(true);
    expect(existsSync(at('etc/ssh/sshd_config.flui-before'))).toBe(false);
  });

  it('unmounts what Flui mounted under its data, and keeps the data when something stays mounted', () => {
    masterInstalled();
    put(
      'proc/mounts',
      `/dev/loop3 ${dir}/var/lib/flui/local xfs rw 0 0\n/dev/sda1 / ext4 rw 0 0\n`,
    );

    const out = run();

    expect(calls()).toContain(`umount -l ${dir}/var/lib/flui/local`);
    expect(calls()).not.toContain('umount -l /\n');
    expect(calls()).toContain('vgchange -an flui-replicated');
    expect(out).toContain(`${GIVE_BACK_MARK.incomplete} storage`);
    expect(existsSync(at('var/lib/flui/storage/app/data'))).toBe(true);
  });

  it('takes Flui’s own K3s settings off even without an uninstaller, and leaves the person’s', () => {
    const k3s = 'etc/rancher/k3s/config.yaml.d';
    put(`${k3s}/20-flui-agent-token.yaml`, 'agent-token: "x"\n', 0o600);
    put(`${k3s}/50-flui-memory.yaml`, '');
    put(`${k3s}/90-mine.yaml`, 'mine: true\n');
    put('etc/rancher/k3s/config.yaml', 'mine: true\n');

    expect(run()).toContain(GIVE_BACK_MARK.done);

    expect(existsSync(at(`${k3s}/20-flui-agent-token.yaml`))).toBe(false);
    expect(existsSync(at(`${k3s}/50-flui-memory.yaml`))).toBe(false);
    expect(read(`${k3s}/90-mine.yaml`)).toBe('mine: true\n');
    expect(read('etc/rancher/k3s/config.yaml')).toBe('mine: true\n');
  });

  it('leaves no empty K3s folder when only Flui’s settings were there', () => {
    put('etc/rancher/k3s/config.yaml.d/20-flui-agent-token.yaml', 'x');
    run();
    expect(existsSync(at('etc/rancher'))).toBe(false);
  });

  it('says when the cluster software would not come off', () => {
    put('var/lib/rancher/k3s/agent/x', '');
    put('etc/rancher/k3s/config.yaml.d/20-flui-agent-token.yaml', 'x');
    expect(run()).toContain(`${GIVE_BACK_MARK.incomplete} cluster-software`);
    expect(
      existsSync(at('etc/rancher/k3s/config.yaml.d/20-flui-agent-token.yaml')),
    ).toBe(false);
  });

  it('leaves the password rule the person chose, and points it out', () => {
    masterInstalled();
    put('etc/ssh/sshd_config.d/00-flui.conf', 'PasswordAuthentication no\n');

    const out = run();

    expect(out).toContain(GIVE_BACK_MARK.keysOnlyKept);
    expect(existsSync(at('etc/ssh/sshd_config.d/00-flui.conf'))).toBe(true);
  });

  it('touches nothing without root', () => {
    masterInstalled();
    const out = run({ FAKE_UID: '1000' });
    expect(out.trim()).toBe(GIVE_BACK_MARK.notRoot);
    expect(calls().trim()).toBe('id -u');
    expect(existsSync(at('etc/flui'))).toBe(true);
  });

  it('runs again on a server already given back, and on one Flui never finished', () => {
    masterInstalled();
    expect(run()).toContain(GIVE_BACK_MARK.done);
    expect(run()).toContain(GIVE_BACK_MARK.done);
    expect(read('etc/fstab')).toBe(
      '# /etc/fstab: static file system information.\nUUID=abc / ext4 defaults 0 1\n',
    );
  });
});

describe('the give-back command', () => {
  it('carries the script whole on one line', () => {
    const command = ownServerGiveBackCommand();
    expect(command).not.toContain('\n');
    expect(command.endsWith('| base64 -d | sudo sh')).toBe(true);
    const encoded = /^echo '([^']+)'/.exec(command)?.[1] ?? '';
    expect(Buffer.from(encoded, 'base64').toString('utf8')).toBe(
      ownServerGiveBackScript(),
    );
    expect(ownServerGiveBackCommand('sh').endsWith('| base64 -d | sh')).toBe(
      true,
    );
  });
});

describe('what the server said', () => {
  it('reads a server given back, and the password rule kept', () => {
    expect(giveBackResultOf(`[Flui] ...\n${GIVE_BACK_MARK.done}\n`)).toEqual({
      outcome: 'given-back',
      passwordRuleKept: false,
    });
    expect(
      giveBackResultOf(
        `${GIVE_BACK_MARK.keysOnlyKept}\n${GIVE_BACK_MARK.done}\n`,
      ).passwordRuleKept,
    ).toBe(true);
  });

  it('names what stayed behind in words', () => {
    const result = giveBackResultOf(
      `${GIVE_BACK_MARK.incomplete} cluster-software flui-access\n`,
    );
    expect(result.outcome).toBe('incomplete');
    expect(result.left).toEqual(['cluster-software', 'flui-access']);
    expect(result.problem).toContain('the cluster software is still there');
    expect(result.problem).toContain('Flui left that line in place');
  });

  it('asks for root, and for another run when the server stopped short', () => {
    expect(giveBackResultOf(GIVE_BACK_MARK.notRoot).outcome).toBe('failed');
    expect(giveBackResultOf('[Flui] Removing').problem).toContain(
      'run the command again',
    );
  });
});
