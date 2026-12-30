import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { nodeBaselineScript } from './node-maintenance.scripts';
import { clusterIsolation, nodeMaintenanceRows } from './node-status.core';
import {
  ISOLATION_GUARD_SCRIPT,
  ISOLATION_SERVICE_UNIT,
  isolationOf,
  serverIsolationChoice,
  serverIsolationEnv,
  serverIsolationModule,
} from './server-isolation.core';

const parses = (script: string) =>
  execFileSync('sh', ['-n'], { input: script });

describe('keeping the pods of a server apart over IPv6', () => {
  const baseline = (serverIsolation?: boolean) =>
    nodeBaselineScript({ securityUpdates: true, serverIsolation });

  it('is done or undone only where somebody decided', () => {
    const undecided = baseline();
    expect(undecided).not.toContain('flui-server-isolation');
    expect(undecided).not.toContain('ip6tables -w 10 -t raw -I');
    // It is still told how it is.
    expect(undecided).toContain('flui_node_server_isolation $server_isolation');

    expect(baseline(true)).toContain(
      'ip6tables -w 10 -t raw -I PREROUTING 1 -i cni0 -j DROP',
    );
    const off = baseline(false);
    expect(off).toContain('systemctl disable --now flui-server-isolation');
    expect(off).toContain('-D PREROUTING -i cni0 -j DROP');
    expect(off).not.toContain('-I PREROUTING 1 -i cni0');
    for (const script of [undecided, baseline(true), off]) parses(script);
  });

  it('is in force before the cluster software starts', () => {
    expect(ISOLATION_SERVICE_UNIT).toContain(
      'Before=k3s.service k3s-agent.service',
    );
    expect(ISOLATION_SERVICE_UNIT).toContain('WantedBy=multi-user.target');
  });

  it('fails out loud where it cannot be done', () => {
    parses(ISOLATION_GUARD_SCRIPT);
    expect(ISOLATION_GUARD_SCRIPT).toMatch(
      /2\)\n\s+echo 'ip6tables is not installed[^\n]+>&2\n\s+exit 1/,
    );
  });

  it('gives a new server the very files an older one gets', () => {
    const module = serverIsolationModule();
    execFileSync('bash', ['-n'], { input: module });
    expect(module).toContain(ISOLATION_GUARD_SCRIPT);
    const step = module
      .split('flui_install_server_isolation() {\n')[1]
      .replace(/}\n$/, '');
    expect(baseline(true)).toContain(step);
    expect(serverIsolationEnv(true)).toEqual({ FLUI_SERVER_ISOLATION: 'on' });
    expect(serverIsolationEnv(undefined)).toEqual({
      FLUI_SERVER_ISOLATION: '',
    });
  });

  /** What this writes is a file of flui-cloud/bootstrap-scripts, copied there by hand. */
  it('has not changed without the file of new servers', () => {
    expect(
      createHash('sha256').update(serverIsolationModule()).digest('hex'),
    ).toBe('3a4bb0a80b4c41975ae319de53b0130f05cce70d5b181b2f637819aad68a1af5');
  });

  it('reads a choice, or none', () => {
    expect(serverIsolationChoice({ serverIsolation: 'on' })).toBe(true);
    expect(serverIsolationChoice({ serverIsolation: 'off' })).toBe(false);
    expect(serverIsolationChoice({})).toBeUndefined();
    expect(serverIsolationChoice(null)).toBeUndefined();
  });

  it('is confirmed by every server, never by the choice', () => {
    const names = ['a', 'b'];
    expect(clusterIsolation(true, names, { a: 1 })).toEqual({
      choice: 'on',
      confirmed: false,
    });
    expect(clusterIsolation(true, names, { a: 1, b: 2 }).confirmed).toBe(false);
    expect(clusterIsolation(undefined, names, { a: 1, b: 1 })).toEqual({
      choice: 'undecided',
      confirmed: true,
    });
    expect(clusterIsolation(true, [], {}).confirmed).toBe(false);
  });

  it('says of each server what it found', () => {
    const rows = nodeMaintenanceRows(
      ['a', 'b', 'c', 'd', 'e'].map((n) => ({ id: n, serverName: n })),
      {
        updates: {},
        reboot: {},
        since: {},
        packages: {},
        boot: {},
        isolation: { a: 0, b: 1, c: 2, d: 3 },
      },
      {},
    );
    expect(rows.map((r) => r.serverIsolation)).toEqual([
      'off',
      'on',
      'no_tool',
      'pods_have_ipv6',
      null,
    ]);
  });
});

describe('what a cluster answers about its servers', () => {
  it.each([
    ['on', { a: 1, b: 1 }],
    ['unknown', {}],
    ['unknown', { a: 1 }],
    ['off', { a: 1, b: 0 }],
    ['off', { b: 2 }],
  ])('is %s for %j', (answer, samples) => {
    expect(isolationOf(['a', 'b'], samples as Record<string, number>)).toBe(
      answer,
    );
  });

  it('is unknown while no server is known', () => {
    expect(isolationOf([], {})).toBe('unknown');
  });
});
