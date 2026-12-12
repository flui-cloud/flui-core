import { spawnSync } from 'node:child_process';
import {
  BYOS_INSTALL_LOG,
  byosInstallBaseUrl,
  byosInstallCommand,
  byosNodeNetwork,
  byosRemoteInstallCommand,
  renderDetachedInstall,
} from './byos-install.util';

describe('byosInstallBaseUrl', () => {
  const fallback = { masterIp: '203.0.113.10', nipHostnameToken: 'warm-finch' };

  it('takes the override first', () => {
    expect(
      byosInstallBaseUrl(
        {
          FLUI_PUBLIC_JOIN_BASE_URL: 'https://join.example.com/',
          API_BASE_URL: 'https://api.example.com/api/v1',
        },
        fallback,
      ),
    ).toBe('https://join.example.com');
  });

  it("points at this installation's own API, not at the new machine", () => {
    expect(
      byosInstallBaseUrl(
        { API_BASE_URL: 'https://api.example.com/api/v1' },
        fallback,
      ),
    ).toBe('https://api.example.com');
  });

  it('never hands a machine a plain-http address', () => {
    const url = byosInstallBaseUrl(
      { API_BASE_URL: 'http://localhost:3000/api/v1' },
      fallback,
    );
    expect(url).toMatch(/^https:\/\/api\.warm-finch.*nip\.io$/);
  });

  it('has nothing to offer without an address of its own or a master', () => {
    expect(byosInstallBaseUrl({}, null)).toBeNull();
  });
});

describe('byosNodeNetwork', () => {
  it('is the network Flui built when there is one', () => {
    expect(byosNodeNetwork('10.250.0.0/16', '203.0.113.10')).toBe(
      '10.250.0.0/16',
    );
  });

  it('is the /24 around a private master address, a LAN', () => {
    expect(byosNodeNetwork(null, '192.168.1.20')).toBe('192.168.1.0/24');
  });

  it("never trusts the /24 around a public address: that is the provider's other customers", () => {
    expect(byosNodeNetwork(null, '203.0.113.10')).toBeUndefined();
    expect(byosNodeNetwork(undefined, undefined)).toBeUndefined();
  });
});

describe('byosInstallCommand', () => {
  it('retries while the creation prepares the install', () => {
    const command = byosInstallCommand('https://api.example.com/x', false);
    expect(command).toContain('--retry-all-errors');
    expect(command).toMatch(/\| sudo bash$/);
    expect(command).not.toContain(' -k ');
  });

  it('accepts a staging certificate only when the cluster asked for one', () => {
    expect(byosInstallCommand('https://x', true)).toContain('curl -k ');
  });
});

describe('byosRemoteInstallCommand', () => {
  it('runs the same command from the person computer over their SSH access', () => {
    const command = byosInstallCommand('https://api.example.com/x', false);
    expect(byosRemoteInstallCommand(command, '203.0.113.10')).toBe(
      `ssh root@203.0.113.10 '${command.replace('| sudo bash', '| bash')}'`,
    );
    const asUbuntu = byosRemoteInstallCommand(
      command,
      '203.0.113.10',
      'ubuntu',
    );
    expect(asUbuntu).toMatch(/^ssh ubuntu@203\.0\.113\.10 /);
    expect(asUbuntu).toContain("| sudo bash'");
  });

  it('keeps a quote inside the command from ending the remote one', () => {
    const remote = byosRemoteInstallCommand("echo 'a'", 'h');
    const result = spawnSync('bash', [
      '-c',
      `printf '%s' ${remote.slice('ssh root@h '.length)}`,
    ]);
    expect(result.stdout.toString()).toBe("echo 'a'");
  });
});

describe('renderDetachedInstall', () => {
  const script = "#!/bin/bash\necho 'it''s here' \"$HOME\"\n";

  function syntaxOk(text: string): boolean {
    return spawnSync('bash', ['-n'], { input: text }).status === 0;
  }

  it('is valid bash, and so is the runner it writes', () => {
    const rendered = renderDetachedInstall({
      script,
      unit: 'flui-join',
      role: 'worker',
      complete: {
        url: "https://api.example.com/join/t0k'en/complete",
        serverName: 'edge-worker-1',
        privateIp: '10.250.0.7',
        insecure: false,
      },
    });
    expect(syntaxOk(rendered)).toBe(true);
    const runner = /<<'FLUI_RUNNER'\n([\s\S]*?)\nFLUI_RUNNER/.exec(
      rendered,
    )![1];
    expect(syntaxOk(runner)).toBe(true);
  });

  it('carries the bootstrap byte for byte, without putting it on a command line', () => {
    const rendered = renderDetachedInstall({
      script,
      unit: 'flui-bootstrap',
      role: 'master',
    });
    const b64 = /echo '([A-Za-z0-9+/=]+)' \| base64 -d/.exec(rendered)![1];
    expect(Buffer.from(b64, 'base64').toString('utf-8')).toBe(script);
  });

  it('refuses a machine that already runs a cluster', () => {
    const rendered = renderDetachedInstall({
      script,
      unit: 'flui-bootstrap',
      role: 'master',
    });
    expect(rendered).toContain('K3s is already on this machine');
    expect(rendered).toContain('exit 1');
  });

  it('hands the install to systemd and logs it where the API reads it', () => {
    const rendered = renderDetachedInstall({
      script,
      unit: 'flui-bootstrap',
      role: 'master',
    });
    expect(rendered).toContain('systemd-run --unit=flui-bootstrap');
    expect(rendered).toContain(`append:${BYOS_INSTALL_LOG}`);
    expect(rendered).toContain('FLUI_MASTER_INSTALLED');
  });

  it('calls back only when told where, and with the address it was given', () => {
    const master = renderDetachedInstall({
      script,
      unit: 'flui-bootstrap',
      role: 'master',
    });
    expect(master).not.toContain('-X POST');
    const worker = renderDetachedInstall({
      script,
      unit: 'flui-join',
      role: 'worker',
      complete: {
        url: 'https://api.example.com/c/1/join/t/complete',
        serverName: 'edge-worker-1',
        privateIp: '10.250.0.7',
        insecure: true,
      },
    });
    expect(worker).toContain('curl -k -fsS -X POST');
    expect(worker).toContain('"privateIp":"10.250.0.7"');
  });
});
