import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NODE_STATUS_SCRIPT } from '../node-maintenance/node-maintenance.scripts';
import {
  askOwnScript,
  askScript,
  parseAsked,
} from './name-servers-ask.scripts';
import {
  LOOK_SCRIPT,
  parseLook,
  readWhole,
} from './name-servers-rescue.scripts';
import {
  changeScript,
  parseServerAnswer,
  rescueScript,
  undoScript,
} from './name-servers.scripts';

/**
 * A server of the test: its files in a folder, and its tools replaced. `timeout`
 * stands for the question to a name server and answers for the ones in
 * `answering`, except for the names of `blind`; `getent` for the system's own
 * lookup.
 */
describe('the scripts that change the name servers of a server', () => {
  let dir: string;
  const at = (name: string) => join(dir, name);
  const read = (name: string) => readFileSync(at(name), 'utf8');

  const stub = (name: string, body: string) => {
    writeFileSync(at(`bin/${name}`), `#!/bin/sh\n${body}\n`);
    chmodSync(at(`bin/${name}`), 0o755);
  };

  const run = (script: string): string => {
    writeFileSync(at('script.sh'), script);
    return execFileSync('sh', [at('script.sh')], {
      env: {
        ...process.env,
        PATH: `${at('bin')}:${process.env.PATH}`,
        FLUI_DNS_PIN: at('pin.conf'),
        FLUI_DNS_PODS: at('pods.conf'),
        FLUI_DNS_K3S: at('k3s/60-flui-names.yaml'),
        FLUI_DNS_UNITS: at('units'),
        FLUI_DNS_KEPT: at('kept'),
        FLUI_DNS_OWN: at('own.conf'),
        FLUI_DNS_SYSTEM: at('system.conf'),
      },
    }).toString();
  };

  const answering = (...servers: string[]) =>
    writeFileSync(at('answering'), servers.join('\n') + '\n');

  /** `10.0.0.53 panel`: that server answers, but not about names with that word. */
  const blind = (...lines: string[]) =>
    writeFileSync(at('blind'), lines.map((one) => `${one}\n`).join(''));

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'flui-names-'));
    for (const one of ['bin', 'units']) mkdirSync(at(one));
    answering('9.9.9.10', '1.1.1.1', '8.8.8.8', '192.0.2.1');
    blind();
    writeFileSync(at('own.conf'), 'nameserver 192.0.2.1\n');
    writeFileSync(
      at('units/k3s.service'),
      `ExecStart=k3s server '--resolv-conf=${at('pods.conf')}'\n`,
    );
    stub(
      'timeout',
      [
        'shift',
        'if [ "$1" = getent ]; then exec "$@"; fi',
        'last=; for one; do asked=$last; last=$one; done',
        `grep -qx -- "$last" "${at('answering')}" || exit 1`,
        `while read -r who label; do [ "$who" = "$last" ] || continue; case "$asked" in *"$label"*) exit 1 ;; esac; done < "${at('blind')}"`,
        String.raw`printf '\106\114\201\200\000\001\000\001\000\000\000\000'`,
      ].join('\n'),
    );
    stub(
      'getent',
      `for one in $(sed -n 's/^nameserver //p' "${at('pods.conf')}"); do grep -qx -- "$one" "${at('answering')}" && exit 0; done; exit 2`,
    );
    stub('sleep', 'exit 0');
    stub('ip', 'exit 0');
    stub('systemctl', `echo "$*" >> "${at('systemctl.log')}"`);
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const chosen = (...servers: string[]) =>
    ({ source: 'addresses', servers }) as const;

  it('asks each one and says who answers', () => {
    answering('9.9.9.10');
    expect(
      parseAsked(run(askScript(['9.9.9.10', '10.0.0.53']))).answers,
    ).toEqual({
      '9.9.9.10': true,
      '10.0.0.53': false,
    });
  });

  it('takes an answer that says the name does not exist for no answer', () => {
    stub(
      'timeout',
      `echo asked >> "${at('asked')}"\n` +
        String.raw`printf '\106\114\201\203\000\001\000\000\000\001\000\000'`,
    );
    writeFileSync(at('own.conf'), '');
    expect(parseAsked(run(askScript(['9.9.9.10']))).answers).toEqual({
      '9.9.9.10': false,
    });
    expect(read('asked').trim().split('\n')).toHaveLength(1);
  });

  const OURS = ['ghcr.io', 'panel.example.com', 'nowhere.example.com'];

  it('says which name found today a new one does not find', () => {
    writeFileSync(at('pods.conf'), 'nameserver 1.1.1.1\n');
    answering('1.1.1.1', '9.9.9.10', '10.0.0.53');
    blind(
      '10.0.0.53 panel',
      '10.0.0.53 nowhere',
      '1.1.1.1 nowhere',
      '9.9.9.10 nowhere',
    );
    expect(
      parseAsked(run(askScript(['9.9.9.10', '10.0.0.53', '10.0.0.54'], OURS))),
    ).toEqual({
      answers: { '9.9.9.10': true, '10.0.0.53': true, '10.0.0.54': false },
      today: ['panel.example.com'],
      steady: ['panel.example.com'],
      misses: [{ address: '10.0.0.53', name: 'panel.example.com' }],
    });
  });

  it('holds nothing against new ones when those of today answer nobody', () => {
    writeFileSync(at('pods.conf'), 'nameserver 10.0.0.99\n');
    blind('9.9.9.10 panel');
    expect(parseAsked(run(askScript(['9.9.9.10'], OURS)))).toEqual({
      answers: { '9.9.9.10': true },
      today: [],
      steady: [],
      misses: [],
    });
  });

  it('does not hold a server to a name only some find today', () => {
    writeFileSync(at('pods.conf'), 'nameserver 1.1.1.1\nnameserver 8.8.8.8\n');
    blind('1.1.1.1 panel');
    expect(
      parseAsked(run(askScript(['9.9.9.10'], OURS.slice(0, 2)))),
    ).toMatchObject({ today: ['panel.example.com'], steady: [] });
  });

  it("asks the provider's own about the same names", () => {
    writeFileSync(at('pods.conf'), 'nameserver 1.1.1.1\n');
    stub('resolvectl', 'echo "Link 2 (eth0): 192.0.2.1"');
    blind('192.0.2.1 panel', '192.0.2.1 nowhere');
    expect(parseAsked(run(askOwnScript(OURS)))).toEqual({
      answers: { provider: true },
      today: ['panel.example.com', 'nowhere.example.com'],
      steady: ['panel.example.com', 'nowhere.example.com'],
      misses: [
        { address: 'provider', name: 'panel.example.com' },
        { address: 'provider', name: 'nowhere.example.com' },
      ],
    });
  });

  it('goes back when the address of Flui is lost, and names it', () => {
    writeFileSync(at('pods.conf'), 'nameserver 1.1.1.1\n');
    stub('getent', 'case "$2" in panel.*) exit 2 ;; esac');
    const said = run(changeScript('c1', chosen('9.9.9.10'), OURS));
    expect(parseServerAnswer(said)).toEqual({
      kind: 'back',
      why: 'panel.example.com stopped being found',
    });
    expect(read('pods.conf')).toBe('nameserver 1.1.1.1\n');
  });

  it('stops a change that started before a rescue, and not one that starts after', () => {
    writeFileSync(at('pods.conf'), 'nameserver 1.1.1.1\n');
    run(changeScript('c1', chosen('9.9.9.10')));
    expect(
      parseServerAnswer(run(rescueScript('rescue-1', chosen('8.8.8.8')))),
    ).toMatchObject({ kind: 'changed' });
    expect(
      parseServerAnswer(run(changeScript('c1', chosen('9.9.9.10')))),
    ).toEqual({ kind: 'rescued' });
    run(undoScript('c1'));
    expect(read('pods.conf')).toBe('nameserver 8.8.8.8\n');

    run(askScript(['9.9.9.10']));
    expect(
      parseServerAnswer(run(changeScript('c2', chosen('9.9.9.10')))),
    ).toMatchObject({ kind: 'changed' });
  });

  it('can be rescued twice', () => {
    run(rescueScript('rescue-1', chosen('8.8.8.8')));
    run(rescueScript('rescue-2', chosen('1.1.1.1')));
    expect(read('pods.conf')).toBe('nameserver 1.1.1.1\n');
  });

  it('asks about no other name once it has taken too long', () => {
    writeFileSync(at('pods.conf'), 'nameserver 1.1.1.1\n');
    stub(
      'date',
      `n=$(cat "${at('clock')}" 2>/dev/null || echo 0); echo $((n + 200)) > "${at('clock')}"; echo $n`,
    );
    expect(parseAsked(run(askScript(['9.9.9.10'], OURS)))).toEqual({
      answers: { '9.9.9.10': true },
      today: [],
      steady: [],
      misses: [],
    });
  });

  it('shows who answers now and who did before the last change', () => {
    writeFileSync(at('pods.conf'), 'nameserver 1.1.1.1\n');
    run(changeScript('c1', chosen('9.9.9.10')));
    answering('1.1.1.1');
    expect(parseLook(run(readWhole(LOOK_SCRIPT)))).toEqual({
      now: [{ address: '9.9.9.10', answers: false }],
      earlier: [{ address: '1.1.1.1', answers: true }],
      standard: [
        { address: '9.9.9.10', answers: false },
        { address: '1.1.1.1', answers: true },
      ],
      cluster: false,
    });
  });

  it("knows when the provider's own were used before the last change", () => {
    stub('resolvectl', 'echo "Link 2 (eth0): 192.0.2.1"');
    run(changeScript('c1', chosen('9.9.9.10')));
    expect(parseLook(run(readWhole(LOOK_SCRIPT)))?.earlier).toEqual([
      { address: 'provider', answers: true },
    ]);
  });

  it('writes both files and keeps what was there', () => {
    writeFileSync(at('pin.conf'), '[Resolve]\nDNS=1.1.1.1 8.8.8.8\n');
    writeFileSync(at('pods.conf'), 'nameserver 1.1.1.1\nnameserver 8.8.8.8\n');

    const said = run(changeScript('c1', chosen('9.9.9.10', '1.1.1.1')));

    expect(parseServerAnswer(said)).toEqual({ kind: 'changed', later: false });
    expect(read('pin.conf')).toBe(
      '[Resolve]\nDNS=9.9.9.10 1.1.1.1\nFallbackDNS=\nDomains=~.\n',
    );
    expect(read('pods.conf')).toBe('nameserver 9.9.9.10\nnameserver 1.1.1.1\n');
    expect(existsSync(at('k3s/60-flui-names.yaml'))).toBe(false);

    expect(parseServerAnswer(run(undoScript('c1')))).toEqual({
      kind: 'undone',
    });
    expect(read('pin.conf')).toBe('[Resolve]\nDNS=1.1.1.1 8.8.8.8\n');
    expect(read('pods.conf')).toBe('nameserver 1.1.1.1\nnameserver 8.8.8.8\n');
  });

  it('never restarts the cluster software', () => {
    run(changeScript('c1', chosen('9.9.9.10')));
    expect(read('systemctl.log')).not.toMatch(/restart k3s/);
  });

  it('goes back by itself when names stop being found', () => {
    writeFileSync(at('pin.conf'), 'before\n');
    writeFileSync(at('pods.conf'), 'nameserver 1.1.1.1\n');

    const said = run(changeScript('c1', chosen('10.0.0.53')));

    expect(parseServerAnswer(said)).toEqual({
      kind: 'back',
      why: 'ghcr.io stopped being found',
    });
    expect(read('pin.conf')).toBe('before\n');
    expect(read('pods.conf')).toBe('nameserver 1.1.1.1\n');
  });

  it('keeps the first copies when the same change runs again after an interruption', () => {
    writeFileSync(at('pods.conf'), 'nameserver 1.1.1.1\n');
    run(changeScript('c1', chosen('9.9.9.10')));
    run(changeScript('c1', chosen('9.9.9.10')));
    run(undoScript('c1'));
    expect(read('pods.conf')).toBe('nameserver 1.1.1.1\n');
    expect(existsSync(at('pin.conf'))).toBe(false);
  });

  it('tells a server set up before the choice about the file, and takes it back', () => {
    writeFileSync(at('units/k3s.service'), 'ExecStart=k3s server\n');
    const said = run(changeScript('c1', chosen('9.9.9.10')));
    expect(parseServerAnswer(said)).toEqual({ kind: 'changed', later: true });
    expect(read('k3s/60-flui-names.yaml')).toBe(
      `resolv-conf: ${at('pods.conf')}\n`,
    );
    run(undoScript('c1'));
    expect(existsSync(at('k3s/60-flui-names.yaml'))).toBe(false);
  });

  it("follows the provider's own, also when they change", () => {
    writeFileSync(at('pin.conf'), 'before\n');
    const said = run(changeScript('c1', { source: 'provider' }));
    expect(parseServerAnswer(said)).toEqual({ kind: 'changed', later: false });
    expect(existsSync(at('pin.conf'))).toBe(false);
    expect(readlinkSync(at('pods.conf'))).toBe(at('own.conf'));
  });

  it('refuses a provider whose name server only answers the server', () => {
    writeFileSync(at('own.conf'), 'nameserver 169.254.169.254\n');
    writeFileSync(at('system.conf'), 'nameserver 127.0.0.53\n');
    writeFileSync(at('pods.conf'), 'nameserver 1.1.1.1\n');
    const said = run(changeScript('c1', { source: 'provider' }));
    expect(parseServerAnswer(said)).toMatchObject({ kind: 'back' });
    expect(read('pods.conf')).toBe('nameserver 1.1.1.1\n');
  });

  it('does nothing when asked to undo a change that never got there', () => {
    writeFileSync(at('pods.conf'), 'nameserver 1.1.1.1\n');
    expect(parseServerAnswer(run(undoScript('other')))).toEqual({
      kind: 'undone',
    });
    expect(read('pods.conf')).toBe('nameserver 1.1.1.1\n');
  });

  it('does not take silence for a yes', () => {
    expect(parseServerAnswer('')).toEqual({ kind: 'unclear', said: '' });
  });

  it.each([
    ['ask', askScript(['9.9.9.10'])],
    ['own', askOwnScript(OURS)],
    ['names', askScript(['9.9.9.10'], OURS)],
    ['look', readWhole(LOOK_SCRIPT)],
    ['change', changeScript('c', chosen('9.9.9.10'))],
    ['provider', changeScript('c', { source: 'provider' })],
    ['undo', undoScript('c')],
    ['rescue', rescueScript('c', chosen('9.9.9.10'))],
    ['status', NODE_STATUS_SCRIPT],
  ])('is a script a shell can read: %s', (name, script) => {
    writeFileSync(at('script.sh'), script);
    expect(() => execFileSync('sh', ['-n', at('script.sh')])).not.toThrow();
  });

  describe('what a server reports', () => {
    const report = () => {
      const out = at('out');
      mkdirSync(out, { recursive: true });
      run(
        NODE_STATUS_SCRIPT.replace(
          /^out=.*$/m,
          `out=${join(out, 'flui_node.prom')}`,
        ),
      );
      return read('out/flui_node.prom')
        .split('\n')
        .filter((line) => line.startsWith('flui_node_name'));
    };

    it('names each one it asks, in order, with the one only the system asks at 0', () => {
      writeFileSync(
        at('pods.conf'),
        'nameserver 9.9.9.10\nnameserver 10.0.0.53\n',
      );
      writeFileSync(
        at('pin.conf'),
        '[Resolve]\nDNS=2620:fe::10 9.9.9.10 10.0.0.53\n',
      );
      expect(report()).toEqual([
        'flui_node_name_servers_own 0',
        'flui_node_name_server_answers{address="9.9.9.10",position="1"} 1',
        'flui_node_name_server_answers{address="10.0.0.53",position="2"} 0',
        'flui_node_name_server_answers{address="2620:fe::10",position="0"} 0',
      ]);
    });

    it("says when they are the provider's own", () => {
      expect(report()).toEqual([
        'flui_node_name_servers_own 1',
        'flui_node_name_server_answers{address="192.0.2.1",position="1"} 1',
      ]);
      run(changeScript('c1', { source: 'provider' }));
      expect(lstatSync(at('pods.conf')).isSymbolicLink()).toBe(true);
      expect(report()[0]).toBe('flui_node_name_servers_own 1');
    });
  });
});
