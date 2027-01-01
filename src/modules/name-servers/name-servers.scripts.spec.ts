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
  ASK_OWN_SCRIPT,
  askScript,
  changeScript,
  parseAsked,
  parseServerAnswer,
  undoScript,
} from './name-servers.scripts';

/**
 * A server of the test: its files in a folder, and its tools replaced. `timeout`
 * stands for the question to a name server and answers for the ones in
 * `answering`; `getent` for the system's own lookup.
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

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'flui-names-'));
    for (const one of ['bin', 'units']) mkdirSync(at(one));
    answering('9.9.9.10', '1.1.1.1', '8.8.8.8', '192.0.2.1');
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
        'for last; do :; done',
        `grep -qx -- "$last" "${at('answering')}" || exit 1`,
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
    expect(parseAsked(run(askScript(['9.9.9.10', '10.0.0.53'])))).toEqual({
      '9.9.9.10': true,
      '10.0.0.53': false,
    });
  });

  it('takes an answer that says the name does not exist for no answer', () => {
    stub(
      'timeout',
      String.raw`printf '\106\114\201\203\000\001\000\000\000\001\000\000'`,
    );
    expect(parseAsked(run(askScript(['9.9.9.10'])))).toEqual({
      '9.9.9.10': false,
    });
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
      why: 'names stopped resolving',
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
    ['own', ASK_OWN_SCRIPT],
    ['change', changeScript('c', chosen('9.9.9.10'))],
    ['provider', changeScript('c', { source: 'provider' })],
    ['undo', undoScript('c')],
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
