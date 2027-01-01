import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IPV6_RESOLVERS_STEP } from '../name-servers/name-servers.scripts';

const PINNED = `[Resolve]
DNS=1.1.1.1 8.8.8.8
FallbackDNS=9.9.9.9
Domains=~.
`;

interface Node {
  ipv6Route: boolean;
  ipv6Reachable: boolean;
  pin?: string;
}

function runStep(dir: string, node: Node) {
  const stubs = join(dir, 'bin');
  execFileSync('mkdir', ['-p', stubs]);
  const stub = (name: string, body: string) => {
    const file = join(stubs, name);
    writeFileSync(file, `#!/bin/sh\n${body}\n`);
    chmodSync(file, 0o755);
  };
  stub(
    'ip',
    node.ipv6Route
      ? 'echo "default via fe80::1 dev eth0 metric 1024"'
      : 'exit 0',
  );
  stub('timeout', node.ipv6Reachable ? 'exit 0' : 'exit 124');
  stub('systemctl', `echo "$*" >> "${join(dir, 'systemctl.log')}"`);

  const pin = join(dir, '99-flui-dns.conf');
  if (node.pin !== undefined) writeFileSync(pin, node.pin);
  const script = join(dir, 'step.sh');
  writeFileSync(
    script,
    `log() { echo "[flui-node-baseline] $*"; }\n${IPV6_RESOLVERS_STEP}`,
  );
  const output = execFileSync('sh', [script], {
    env: {
      ...process.env,
      PATH: `${stubs}:${process.env.PATH}`,
      FLUI_DNS_PIN: pin,
    },
  }).toString();
  const restarts = existsSync(join(dir, 'systemctl.log'))
    ? readFileSync(join(dir, 'systemctl.log'), 'utf8')
    : '';
  const after = existsSync(pin) ? readFileSync(pin, 'utf8') : undefined;
  return { output, restarts, after };
}

describe('the step that puts IPv6 resolvers first', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'flui-dns-step-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('puts them ahead of the pinned IPv4 resolvers on a node that reaches them', () => {
    const { output, restarts, after } = runStep(dir, {
      ipv6Route: true,
      ipv6Reachable: true,
      pin: PINNED,
    });

    expect(after).toContain('DNS=2606:4700:4700::1111 1.1.1.1 8.8.8.8\n');
    expect(after).toContain('FallbackDNS=9.9.9.9\n');
    expect(after).toContain('Domains=~.\n');
    expect(restarts).toBe('restart systemd-resolved\n');
    expect(output).toContain('names resolve through IPv6 resolvers first');
  });

  it('puts the IPv6 address of the first chosen service ahead on a new server', () => {
    const { after } = runStep(dir, {
      ipv6Route: true,
      ipv6Reachable: true,
      pin: PINNED.replace('1.1.1.1 8.8.8.8', '9.9.9.10 1.1.1.1'),
    });

    expect(after).toContain('DNS=2620:fe::10 9.9.9.10 1.1.1.1\n');
  });

  it('pushes out no server somebody chose when there is no room for one more', () => {
    const three = PINNED.replace('1.1.1.1 8.8.8.8', '9.9.9.10 1.1.1.1 8.8.8.8');
    const { restarts, after } = runStep(dir, {
      ipv6Route: true,
      ipv6Reachable: true,
      pin: three,
    });

    expect(after).toBe(three);
    expect(restarts).toBe('');
  });

  it('changes nothing the next day, once they are there', () => {
    runStep(dir, { ipv6Route: true, ipv6Reachable: true, pin: PINNED });
    const first = readFileSync(join(dir, '99-flui-dns.conf'), 'utf8');
    rmSync(join(dir, 'systemctl.log'));

    const { restarts, after } = runStep(dir, {
      ipv6Route: true,
      ipv6Reachable: true,
    });

    expect(after).toBe(first);
    expect(restarts).toBe('');
  });

  it.each([
    ['has no IPv6 route', { ipv6Route: false, ipv6Reachable: true }],
    ['cannot reach them', { ipv6Route: true, ipv6Reachable: false }],
  ])('leaves the resolvers as they are on a node that %s', (_, node) => {
    const { restarts, after } = runStep(dir, { ...node, pin: PINNED });

    expect(after).toBe(PINNED);
    expect(restarts).toBe('');
  });

  it('keeps the resolvers a node was given at install', () => {
    const own = PINNED.replace('DNS=1.1.1.1 8.8.8.8', 'DNS=10.0.0.53');
    const { restarts, after } = runStep(dir, {
      ipv6Route: true,
      ipv6Reachable: true,
      pin: own,
    });

    expect(after).toBe(own);
    expect(restarts).toBe('');
  });

  it('writes no file on a node whose owner opted out of pinned resolvers', () => {
    const { restarts, after } = runStep(dir, {
      ipv6Route: true,
      ipv6Reachable: true,
    });

    expect(after).toBeUndefined();
    expect(restarts).toBe('');
  });
});
