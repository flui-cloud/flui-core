import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CliByosPurgeService } from './cli-byos-purge.service';

/**
 * The script this builds runs as root on somebody's machine and is the only
 * thing between "uninstalled" and "a host that cannot be installed on again".
 */
describe('the BYOS purge script', () => {
  const script = (removeAccess = false) =>
    new CliByosPurgeService({} as never).buildScript(removeAccess, null);

  it('takes the management tunnel down before removing its keys', () => {
    const s = script();
    expect(s).toContain('wg-quick down');
    expect(s).toContain('systemctl disable "wg-quick@$iface"');
    expect(s.indexOf('wg-quick down')).toBeLessThan(
      s.indexOf('rm -f /etc/wireguard/flui'),
    );
  });

  it('removes only Flui’s own WireGuard files', () => {
    // An operator may run tunnels of their own on the same host.
    const s = script();
    expect(s).toContain('/etc/wireguard/flui*.conf');
    expect(s).not.toContain('rm -rf /etc/wireguard');
  });

  it('takes off the rule that keeps pods apart, after what puts it back', () => {
    const s = script();
    expect(s).toContain('flui-server-isolation.timer');
    expect(s.indexOf('for u in flui-server-isolation.timer')).toBeLessThan(
      s.indexOf('-D PREROUTING -i cni0 -j DROP'),
    );
  });

  it('clears the K3s node password', () => {
    // A fresh install mints a different one and k3s refuses it.
    expect(script()).toContain('/etc/rancher/node');
  });

  it('removes Flui’s K3s settings whether or not K3s is still installed, and only those', () => {
    const lines = script()
      .split('\n')
      .filter((l) => l.includes('/etc/rancher'))
      .filter((l) => !l.includes('.bashrc'));
    const after = (files: string[]) => {
      const root = mkdtempSync(join(tmpdir(), 'purge-'));
      const dir = join(root, 'k3s/config.yaml.d');
      mkdirSync(dir, { recursive: true });
      for (const f of files) writeFileSync(join(dir, f), '');
      execFileSync('bash', [
        '-c',
        lines.join('\n').replaceAll('/etc/rancher', root),
      ]);
      return existsSync(dir) ? readdirSync(dir) : null;
    };
    const flui = ['10-flui-tls-san.yaml', '20-flui-agent-token.yaml'];
    expect(after([...flui, '90-mine.yaml'])).toEqual(['90-mine.yaml']);
    expect(after(flui)).toBeNull();
  });

  it('still uninstalls K3s and the firewall table', () => {
    const s = script();
    expect(s).toContain('k3s-uninstall.sh');
    expect(s).toContain('delete table inet flui');
  });

  it('never tears down SSH access unless asked', () => {
    expect(script(false)).not.toContain('authorized_keys');
  });
});
