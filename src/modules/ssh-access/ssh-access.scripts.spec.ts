import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseSshRead } from './ssh-access.core';
import {
  SSH_MARK,
  SSH_POLICY_FILE,
  SSH_REVERT_AFTER_SECONDS,
  sshAddKeyScript,
  sshConfirmScript,
  sshPasswordOffScript,
  sshPasswordRestoreScript,
  sshReadScript,
} from './ssh-access.scripts';

const ED25519_TYPE_BLOB =
  'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIC9aIpxssrUm25bmCv1xBXTX9smZLjqcOVpB0tm9bOqY';
const CLOUD_ROOT_KEY =
  'no-port-forwarding,command="echo \'Please login as debian\';sleep 10" ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBG1j+cwqvEws7GQaDUlSrdLEfnYuzB+wokuaqlQe17Rj4NfNkE3KZEBe/itUYX8Xo8bo1sx3pTuhGWU8gaKlj4Q= ec';

const FAKE_SSHD = `#!/bin/sh
cfg="$ROOT/etc/ssh/sshd_config"
files=""
if grep -qiE '^[[:space:]]*Include' "$cfg"; then
  for f in "$ROOT"/etc/ssh/sshd_config.d/*.conf; do [ -f "$f" ] && files="$files $f"; done
fi
files="$files $cfg"
if [ "$1" = "-t" ]; then
  if cat $files | grep -q BROKEN; then echo "line 1: Bad configuration option: BROKEN" >&2; exit 255; fi
  exit 0
fi
cat $files | awk -v force="$FORCE_PASSWORD" '
  BEGIN { d["passwordauthentication"]="yes"; d["kbdinteractiveauthentication"]="no"; d["usepam"]="yes"; d["permitrootlogin"]="prohibit-password"; d["authorizedkeysfile"]=".ssh/authorized_keys .ssh/authorized_keys2" }
  /^[ \\t]*#/ || NF==0 { next }
  { k=tolower($1); if (k=="include") next; if (!(k in seen)) { seen[k]=1; v=$2; for(i=3;i<=NF;i++) v=v" "$i; s[k]=v } }
  END { for (k in d) { v=(k in s)?s[k]:d[k]; if (k=="passwordauthentication" && force!="") v=force; print k" "v } }'
`;

const FAKES: Record<string, string> = {
  sshd: FAKE_SSHD,
  id: `#!/bin/sh
[ "$1" = -u ] && { echo "\${FAKE_UID:-0}"; exit 0; }
[ "$1" = -gn ] && { echo staff; exit 0; }
exec /usr/bin/id "$@"
`,
  getent: `#!/bin/sh
echo "$2:x:0:0::$ROOT/home/$2:/bin/sh"
`,
  chown: '#!/bin/sh\nexit 0\n',
  systemctl: `#!/bin/sh
echo "$*" >> "$ROOT/systemctl.log"
exit 0
`,
  nft: `#!/bin/sh
[ -n "$FAKE_NFT" ] || exit 1
printf '%s\n' "$FAKE_NFT"
`,
  journalctl: `#!/bin/sh
echo "$*" > "$ROOT/journalctl.log"
[ -n "$FAKE_JOURNAL" ] && printf '%s\n' "$FAKE_JOURNAL"
exit 0
`,
  'systemd-run': `#!/bin/sh
[ -n "$FAIL_TIMER" ] && exit 1
echo "$*" > "$ROOT/systemd-run.log"
for last; do :; done
printf '%s' "$last" > "$ROOT/revert.sh"
`,
};

const MAIN_CONFIG = `Include /etc/ssh/sshd_config.d/*.conf
PermitRootLogin yes
KbdInteractiveAuthentication no
UsePAM yes
`;

interface Server {
  root: string;
  run(script: string, env?: Record<string, string>): string;
  fireUndo(): void;
  file(path: string): string;
  exists(path: string): boolean;
}

function server(options: { main?: string; cloudInit?: string } = {}): Server {
  const root = mkdtempSync(join(tmpdir(), 'flui-ssh-'));
  for (const dir of ['etc/ssh/sshd_config.d', 'run', 'bin', 'home/root']) {
    mkdirSync(join(root, dir), { recursive: true });
  }
  for (const [name, body] of Object.entries(FAKES)) {
    writeFileSync(join(root, 'bin', name), body);
    chmodSync(join(root, 'bin', name), 0o755);
  }
  const scoped = (text: string) =>
    text
      .replaceAll('/etc/ssh', `${root}/etc/ssh`)
      .replaceAll('/run/', `${root}/run/`);
  writeFileSync(
    join(root, 'etc/ssh/sshd_config'),
    scoped(options.main ?? MAIN_CONFIG),
  );
  writeFileSync(
    join(root, 'etc/ssh/sshd_config.d/50-cloud-init.conf'),
    options.cloudInit ?? 'PasswordAuthentication yes\n',
  );
  return {
    root,
    run(script, env = {}) {
      const result = spawnSync('/bin/sh', [], {
        input: scoped(script),
        env: { PATH: `${root}/bin:/usr/bin:/bin`, ROOT: root, ...env },
        encoding: 'utf8',
      });
      return `${result.stdout}${result.stderr}`;
    },
    fireUndo() {
      spawnSync('/bin/sh', [], {
        input: readFileSync(join(root, 'revert.sh'), 'utf8'),
        env: { PATH: `${root}/bin:/usr/bin:/bin`, ROOT: root },
      });
    },
    file: (path) => readFileSync(scoped(path), 'utf8'),
    exists: (path) => existsSync(scoped(path)),
  };
}

describe('reading a server’s SSH', () => {
  it('reports password login as sshd resolves it, and the keys root accepts', () => {
    const s = server();
    mkdirSync(join(s.root, 'home/root/.ssh'));
    writeFileSync(
      join(s.root, 'home/root/.ssh/authorized_keys'),
      `# keys\n${ED25519_TYPE_BLOB} me\n\n${CLOUD_ROOT_KEY}\n`,
    );
    const state = parseSshRead(s.run(sshReadScript('root')));
    expect(state).toEqual({
      passwordLogin: 'on',
      rootLogin: 'password',
      fluiRule: false,
      readsDropIns: true,
      throughControl: false,
      keys: [
        expect.objectContaining({ type: 'ssh-ed25519', usable: true }),
        expect.objectContaining({ type: 'ecdsa-sha2-nistp256', usable: false }),
      ],
    });
  });

  it('says when each personal key last logged in, leaving out Flui’s certificates and other accounts', () => {
    const s = server();
    mkdirSync(join(s.root, 'home/root/.ssh'));
    writeFileSync(
      join(s.root, 'home/root/.ssh/authorized_keys'),
      `${ED25519_TYPE_BLOB} me\n${CLOUD_ROOT_KEY}\n`,
    );
    const fp = 'SHA256:H073C8ENGqC+UpXLud4YMkYDn0zVvLE0uRn9uDtzzJA';
    const accepted = (at: string, rest: string) =>
      `${at} host sshd[1]: Accepted publickey for ${rest}`;
    const journal = [
      accepted(
        '1797100000.1',
        `root from 192.0.2.1 port 1 ssh2: ED25519 ${fp}`,
      ),
      'host sshd[2]: Failed password for root from 192.0.2.7 port 2 ssh2',
      accepted(
        '1797100500.2',
        `root from 192.0.2.1 port 3 ssh2: ED25519 ${fp}`,
      ),
      accepted(
        '1797100900.3',
        `root from 192.0.2.9 port 4 ssh2: ED25519-CERT SHA256:cert ID flui (serial 0) CA ED25519 ${fp}`,
      ),
      accepted(
        '1797101000.4',
        `rootless from 192.0.2.1 port 5 ssh2: ED25519 ${fp}`,
      ),
    ].join('\n');
    const state = parseSshRead(
      s.run(sshReadScript('root'), { FAKE_JOURNAL: journal }),
    );
    expect(state?.keys.map((k) => k.lastLogin)).toEqual([
      new Date(1_797_100_500_000).toISOString(),
      undefined,
    ]);
    expect(readFileSync(join(s.root, 'journalctl.log'), 'utf8')).toContain(
      '--since -7d --no-pager -q -o short-unix -t sshd -t sshd-session',
    );
  });

  it('says when the live firewall lets SSH in only from Flui’s control', () => {
    const s = server();
    const read = (rules: string) =>
      parseSshRead(s.run(sshReadScript('root'), { FAKE_NFT: rules }))
        ?.throughControl;
    expect(
      read(
        'ip saddr { 198.51.100.7/32 } tcp dport 22 accept comment "ssh from the control"',
      ),
    ).toBe(true);
    expect(read('tcp dport 22 accept')).toBe(false);
  });

  it('says so when Flui does not log in as root', () => {
    expect(server().run(sshReadScript('root'), { FAKE_UID: '1000' })).toContain(
      SSH_MARK.notRoot,
    );
  });
});

describe('turning password login off', () => {
  it('writes a rule read before the provider’s, keeps root to keys and arms the undo', () => {
    const s = server();
    const out = s.run(sshPasswordOffScript());
    expect(out).toContain(SSH_MARK.applied);
    expect(out).toContain(SSH_MARK.done);
    const policy = s.file(SSH_POLICY_FILE);
    expect(policy).toContain('PasswordAuthentication no');
    expect(policy).toContain('KbdInteractiveAuthentication no');
    expect(policy).toContain('PermitRootLogin prohibit-password');
    expect(readFileSync(join(s.root, 'systemd-run.log'), 'utf8')).toContain(
      `--on-active=${SSH_REVERT_AFTER_SECONDS}`,
    );
    expect(readFileSync(join(s.root, 'systemctl.log'), 'utf8')).toMatch(
      /reload ssh/,
    );
    expect(parseSshRead(s.run(sshReadScript('root')))).toEqual(
      expect.objectContaining({ passwordLogin: 'off', fluiRule: true }),
    );
  });

  it('is confirmed over a new connection, and then stays', () => {
    const s = server();
    s.run(sshPasswordOffScript());
    expect(s.run(sshConfirmScript())).toContain(SSH_MARK.confirmed);
    expect(readFileSync(join(s.root, 'systemctl.log'), 'utf8')).toMatch(
      /stop flui-ssh-revert\.timer/,
    );
    expect(s.exists(SSH_POLICY_FILE)).toBe(true);
  });

  it('undoes itself when Flui does not come back, and the confirmation says so', () => {
    const s = server();
    s.run(sshPasswordOffScript());
    s.fireUndo();
    expect(s.exists(SSH_POLICY_FILE)).toBe(false);
    expect(s.run(sshConfirmScript())).toContain(SSH_MARK.reverted);
    expect(parseSshRead(s.run(sshReadScript('root')))?.passwordLogin).toBe(
      'on',
    );
  });

  it('puts the previous rule back when the undo fires on a second change', () => {
    const s = server();
    s.run(sshPasswordOffScript());
    s.run(sshConfirmScript());
    const confirmed = s.file(SSH_POLICY_FILE);
    writeFileSync(
      join(s.root, 'etc/ssh/sshd_config.d/00-flui.conf'),
      'PasswordAuthentication yes\n',
    );
    s.run(sshPasswordOffScript());
    s.fireUndo();
    expect(s.file(SSH_POLICY_FILE)).toBe('PasswordAuthentication yes\n');
    expect(confirmed).toContain('PasswordAuthentication no');
  });

  it('changes nothing the second time', () => {
    const s = server();
    s.run(sshPasswordOffScript());
    s.run(sshConfirmScript());
    const out = s.run(sshPasswordOffScript());
    expect(out).toContain(SSH_MARK.unchanged);
    expect(out).not.toContain(SSH_MARK.applied);
  });

  it('leaves a root already kept to keys or shut out as it was', () => {
    const s = server({
      main: MAIN_CONFIG.replace('PermitRootLogin yes', 'PermitRootLogin no'),
    });
    s.run(sshPasswordOffScript());
    expect(s.file(SSH_POLICY_FILE)).not.toContain('PermitRootLogin');
  });

  it('removes its rule when sshd rejects the configuration', () => {
    const s = server({ main: `${MAIN_CONFIG}BROKEN yes\n` });
    const out = s.run(sshPasswordOffScript());
    expect(out).toContain(SSH_MARK.invalid);
    expect(out).toContain('Bad configuration option');
    expect(s.exists(SSH_POLICY_FILE)).toBe(false);
  });

  it('removes its rule when another setting keeps password login on', () => {
    const s = server();
    const out = s.run(sshPasswordOffScript(), { FORCE_PASSWORD: 'yes' });
    expect(out).toContain(SSH_MARK.notEffective);
    expect(s.exists(SSH_POLICY_FILE)).toBe(false);
  });

  it('changes nothing on a server whose SSH does not read the drop-in folder', () => {
    const s = server({
      main: 'PermitRootLogin yes\nPasswordAuthentication yes\n',
    });
    expect(s.run(sshPasswordOffScript())).toContain(SSH_MARK.noDropIns);
    expect(s.exists(SSH_POLICY_FILE)).toBe(false);
  });

  it('changes nothing when the server cannot schedule the undo', () => {
    const s = server();
    expect(s.run(sshPasswordOffScript(), { FAIL_TIMER: '1' })).toContain(
      SSH_MARK.noTimer,
    );
    expect(s.exists(SSH_POLICY_FILE)).toBe(false);
  });
});

describe('giving each server its own setting back', () => {
  it('removes Flui’s rule, once', () => {
    const s = server();
    s.run(sshPasswordOffScript());
    s.run(sshConfirmScript());
    expect(s.run(sshPasswordRestoreScript())).toContain(SSH_MARK.applied);
    expect(s.exists(SSH_POLICY_FILE)).toBe(false);
    expect(parseSshRead(s.run(sshReadScript('root')))?.passwordLogin).toBe(
      'on',
    );
    expect(s.run(sshPasswordRestoreScript())).toContain(SSH_MARK.unchanged);
  });
});

describe('adding a personal key', () => {
  const line = `${ED25519_TYPE_BLOB} person's laptop`;

  it('creates the folder and the file, then adds the key once', () => {
    const s = server();
    expect(s.run(sshAddKeyScript('root', line, ED25519_TYPE_BLOB))).toContain(
      SSH_MARK.applied,
    );
    expect(
      readFileSync(join(s.root, 'home/root/.ssh/authorized_keys'), 'utf8'),
    ).toBe(`${line}\n`);
    expect(s.run(sshAddKeyScript('root', line, ED25519_TYPE_BLOB))).toContain(
      SSH_MARK.unchanged,
    );
  });

  it('starts a new line after a file that does not end with one', () => {
    const s = server();
    mkdirSync(join(s.root, 'home/root/.ssh'));
    writeFileSync(
      join(s.root, 'home/root/.ssh/authorized_keys'),
      CLOUD_ROOT_KEY,
    );
    s.run(sshAddKeyScript('root', line, ED25519_TYPE_BLOB));
    expect(
      readFileSync(join(s.root, 'home/root/.ssh/authorized_keys'), 'utf8'),
    ).toBe(`${CLOUD_ROOT_KEY}\n${line}\n`);
  });
});
