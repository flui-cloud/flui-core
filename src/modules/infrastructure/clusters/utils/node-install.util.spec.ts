import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  InstallStopped,
  installStateScript,
  platformInstallState,
  readInstallCheck,
  firstServerCheckScript,
  resumeInstallScript,
} from './node-install.util';

const K3S_FAILED = [
  '[2026-01-01 10:00:00] ERROR: K3s v1.34.1+k3s1 could not be downloaded and verified',
  '[Bootstrap] ERROR: k3s-master-init.sh execution failed',
].join('\n');

/** The scripts, run by a real shell on a copy of a server's file tree. */
class FakeServer {
  readonly root = fs.mkdtempSync(path.join(os.tmpdir(), 'flui-install-'));
  private readonly bin = path.join(this.root, 'bin');

  constructor(cloudInitStatus = 'error') {
    this.command('cloud-init', `echo 'status: ${cloudInitStatus}'`);
    this.command('systemctl', 'exit 3');
    this.command('pgrep', 'exit 1');
    this.command('systemd-run', `echo "$@" >> ${this.root}/started`);
    this.command('flock', 'exit 0');
    this.write('/var/log/cloud-init-output.log', `${K3S_FAILED}\n`);
    this.write('/var/lib/cloud/instance/scripts/part-001', '#!/bin/bash\n');
    this.write('/run/cloud-init/result.json', '{}');
  }

  command(name: string, body: string): void {
    fs.mkdirSync(this.bin, { recursive: true });
    fs.writeFileSync(path.join(this.bin, name), `#!/bin/sh\n${body}\n`, {
      mode: 0o755,
    });
  }

  write(file: string, content: string): void {
    const full = path.join(this.root, file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }

  remove(file: string): void {
    fs.rmSync(path.join(this.root, file));
  }

  read(file: string): string {
    const full = path.join(this.root, file);
    return fs.existsSync(full) ? fs.readFileSync(full, 'utf-8') : '';
  }

  run(script: string): string {
    const here = script.replaceAll(
      /(?<![\w/])\/(var|run|etc)\//g,
      `${this.root}/$1/`,
    );
    const done = spawnSync('/bin/bash', ['-c', here], {
      env: { PATH: `${this.bin}:/usr/bin:/bin` },
      encoding: 'utf-8',
    });
    expect(done.status).toBe(0);
    return done.stdout;
  }

  resume() {
    return readInstallCheck(this.run(resumeInstallScript()));
  }

  starts(): number {
    return this.read('started').split('\n').filter(Boolean).length;
  }
}

describe('an install that ended in error on a bought server', () => {
  let server: FakeServer;
  beforeEach(() => {
    server = new FakeServer();
  });
  afterEach(() => fs.rmSync(server.root, { recursive: true, force: true }));

  it('is run again on the same server, and the reason is the server’s own sentence', () => {
    expect(server.resume()).toEqual({
      outcome: 'restarted',
      reason: 'K3s v1.34.1+k3s1 could not be downloaded and verified',
      run: 2,
    });
    expect(server.read('started')).toContain(
      '/var/lib/cloud/instance/scripts/part-001',
    );
    expect(server.read('/var/log/cloud-init-output.log')).toContain(
      '[Flui] Running the installation again (2 of 3)',
    );
  });

  it('on the first server is reported, never run again, once K3s is there', () => {
    server.write('/etc/rancher/k3s/k3s.yaml', '');
    const check = () => server.run(firstServerCheckScript());

    expect(readInstallCheck(check())).toMatchObject({
      outcome: 'has-k3s',
      reason: 'K3s v1.34.1+k3s1 could not be downloaded and verified',
    });
    expect(server.starts()).toBe(0);

    server.write('/var/log/flui-bootstrap-complete', '');
    expect(platformInstallState(check())).toBe('installed');
    expect(readInstallCheck(check()).outcome).toBe('goes-on');
  });

  it('is run again twice at most, whoever asks', () => {
    const outcomes = [1, 2, 3, 4].map(() => server.resume());

    expect(outcomes.map((o) => o.outcome)).toEqual([
      'restarted',
      'restarted',
      'given-up',
      'given-up',
    ]);
    expect(outcomes[3].run).toBe(3);
    expect(server.starts()).toBe(2);
  });

  it('counts a run that could not be started, so it does not try for ever', () => {
    server.command('systemd-run', 'exit 1');

    expect([1, 2, 3].map(() => server.resume().outcome)).toEqual([
      'goes-on',
      'goes-on',
      'given-up',
    ]);
  });

  it('is left alone while another request is starting it', () => {
    server.command('flock', 'exit 1');

    expect(server.resume().outcome).toBe('goes-on');
    expect(server.starts()).toBe(0);
    expect(server.read('/var/lib/flui/install-reruns')).toBe('');
  });

  it('is looked at again once the lock is held, so two requests start it once', () => {
    server.command(
      'flock',
      `echo '#!/bin/sh' > ${server.root}/bin/systemctl; echo 'exit 0' >> ${server.root}/bin/systemctl`,
    );

    expect(server.resume().outcome).toBe('goes-on');
    expect(server.starts()).toBe(0);
  });

  it('writes nothing on a server whose install goes on', () => {
    server.command('pgrep', 'exit 0');

    server.resume();

    expect(fs.existsSync(path.join(server.root, 'var/lib/flui'))).toBe(false);
  });

  it('clears what is left of the last run, only when it starts another', () => {
    server.command(
      'systemctl',
      `echo "$@" >> ${server.root}/asked; [ "$1" = is-active ] && exit 3; exit 1`,
    );
    const cleared = () =>
      server
        .read('asked')
        .split('\n')
        .filter((line) => line && !line.startsWith('is-active'));

    server.write('/etc/systemd/system/k3s.service', '');
    server.resume();
    expect(cleared()).toEqual([]);

    server.remove('/etc/systemd/system/k3s.service');
    expect(server.resume().outcome).toBe('restarted');
    expect(cleared()).toEqual([
      'kill -s KILL flui-bootstrap',
      'reset-failed flui-bootstrap',
    ]);
  });

  it('is started as cloud-init runs it: what it leaves in the background outlives it', () => {
    server.resume();

    expect(server.read('started').trim().split(' ')).toEqual([
      '--unit=flui-bootstrap',
      '--collect',
      '--property=KillMode=process',
      '--property=TasksMax=infinity',
      `--property=StandardOutput=append:${server.root}/var/log/cloud-init-output.log`,
      `--property=StandardError=append:${server.root}/var/log/cloud-init-output.log`,
      '/bin/bash',
      `${server.root}/var/lib/cloud/instance/scripts/part-001`,
    ]);
  });

  it('is not run again once K3s is there', () => {
    for (const unit of ['k3s', 'k3s-agent']) {
      const file = `/etc/systemd/system/${unit}.service`;
      server.write(file, '');
      expect(server.resume()).toMatchObject({
        outcome: 'has-k3s',
        reason: 'K3s v1.34.1+k3s1 could not be downloaded and verified',
      });
      server.remove(file);
    }
    expect(server.starts()).toBe(0);
  });

  it('is left to the wait for the kubeconfig when that has just been written', () => {
    server.write('/etc/systemd/system/k3s.service', '');
    server.write('/etc/rancher/k3s/k3s.yaml', '');

    expect(server.resume().outcome).toBe('goes-on');
    expect(server.starts()).toBe(0);
  });

  it.each([
    ['the run Flui started', 'systemctl'],
    ['a run started by hand', 'pgrep'],
  ])('is not run again while %s goes on', (_who, tool) => {
    server.command(tool, 'exit 0');

    expect(server.resume().outcome).toBe('goes-on');
    expect(server.starts()).toBe(0);
    expect(platformInstallState(server.run(installStateScript(false)))).toBe(
      'installing',
    );
  });

  it('is not taken for ended while cloud-init reports an early error and has yet to run it', () => {
    server.remove('/run/cloud-init/result.json');

    expect(server.resume().outcome).toBe('goes-on');
    expect(server.starts()).toBe(0);
  });

  it.each(['/var/log/flui-bootstrap-complete', '/var/log/k3s-worker-ready'])(
    'is over when %s says so',
    (marker) => {
      server.write(marker, '');

      expect(server.resume().outcome).toBe('goes-on');
      expect(platformInstallState(server.run(installStateScript(false)))).toBe(
        'installed',
      );
    },
  );

  it('says it stopped to who waits for the platform', () => {
    expect(platformInstallState(server.run(installStateScript(false)))).toBe(
      'stopped',
    );
  });
});

describe('the install script among the processes of a server', () => {
  const [, pattern] = /pgrep -f '([^']+)'/.exec(installStateScript(false))!;
  const running = (commandLine: string) =>
    spawnSync('grep', ['-qE', pattern], { input: commandLine }).status === 0;

  it.each([
    '/bin/bash /var/lib/cloud/instance/scripts/part-001',
    'bash /tmp/k3s-master-init.sh',
    '/bin/bash ./k3s-worker-init.sh',
    'bash -x /tmp/k3s-worker-init.sh --verbose',
    'bash part-001',
  ])('is seen running as %s', (commandLine) => {
    expect(running(commandLine)).toBe(true);
  });

  it.each([
    'tail -f /var/lib/cloud/instance/scripts/part-001',
    'vim /tmp/k3s-master-init.sh',
    'bash /tmp/k3s-master-init.sh.bak',
    'bash /usr/local/bin/check-control-cluster.sh',
    'bash -c cat /var/lib/cloud/instance/scripts/part-001',
  ])('is not mistaken for %s', (commandLine) => {
    expect(running(commandLine)).toBe(false);
  });

  it('is not mistaken for the shell that asks', () => {
    for (const script of [resumeInstallScript(), installStateScript(false)]) {
      expect(running(`bash -c ${script.replaceAll('\n', ' ')}`)).toBe(false);
    }
  });
});

describe('the reason an install stopped for', () => {
  it('is the first error, not what says that the caller failed too', () => {
    const out = [
      '\u001b[0;31m[10:00:00]\u001b[0m ERROR: Failed to download Vector - check /var/log/x',
      '[2026-01-01 10:00:00] ERROR: Flui.cloud base initialization failed',
      '[Bootstrap] ERROR: k3s-master-init.sh execution failed',
      'install-given-up 1',
    ].join('\n');

    expect(readInstallCheck(out).reason).toBe(
      'Failed to download Vector - check /var/log/x',
    );
  });

  it('is the last run’s', () => {
    const out = [
      K3S_FAILED,
      '[Flui] Running the installation again (2 of 3)',
      '[2026-01-01 10:02:00] ERROR: Failed to install nfs-kernel-server',
      'install-given-up 2',
    ].join('\n');

    expect(new InstallStopped('wl-master', readInstallCheck(out)).message).toBe(
      'wl-master stopped installing after 2 attempts: Failed to install nfs-kernel-server',
    );
  });

  it('is the last run’s after more than one', () => {
    const out = [
      K3S_FAILED,
      '[Flui] Running the installation again (2 of 3)',
      '[2026-01-01 10:02:00] ERROR: Failed to install nfs-kernel-server',
      '[Flui] Running the installation again (3 of 3)',
      '[2026-01-01 10:04:00] ERROR: Failed to download flui-init.sh',
      'install-given-up 3',
    ].join('\n');

    expect(readInstallCheck(out).reason).toBe(
      'Failed to download flui-init.sh',
    );
  });

  it('is cut to what a person reads', () => {
    const { reason } = readInstallCheck(
      `[10:00:00] ERROR: ${'x'.repeat(5000)}\ninstall-given-up 3`,
    );

    expect(reason).toHaveLength(300);
    expect(reason.endsWith('…')).toBe(true);
  });

  it('points at the log when the server said nothing', () => {
    expect(readInstallCheck('install-given-up 1').reason).toContain(
      '/var/log/cloud-init-output.log',
    );
  });

  it('goes on when the server answered nothing Flui knows', () => {
    expect(readInstallCheck('').outcome).toBe('goes-on');
    expect(readInstallCheck(undefined).outcome).toBe('goes-on');
  });
});
