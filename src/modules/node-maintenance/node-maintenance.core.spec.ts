import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as yaml from 'js-yaml';
import {
  BASELINE_PLAN,
  baselineManifest,
  REBOOT_AGENT_PLAN,
  REBOOT_LABEL,
  REBOOT_SERVER_PLAN,
  rebootManifest,
  rebootRound,
  NodeRebootView,
  nodeRebootView,
} from './node-maintenance.core';
import {
  baselineVersion,
  METADATA_GUARD_SCRIPT,
  NODE_STATUS_SCRIPT,
  nodeBaselineScript,
  rebootScript,
} from './node-maintenance.scripts';

function shellParses(script: string): void {
  const dir = mkdtempSync(join(tmpdir(), 'flui-script-'));
  try {
    const file = join(dir, 's.sh');
    writeFileSync(file, script);
    execFileSync('sh', ['-n', file]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const docsOf = (manifest: string) =>
  yaml.loadAll(manifest) as Array<Record<string, any>>;

describe('the scripts a node runs', () => {
  it('parse as shell', () => {
    shellParses(nodeBaselineScript());
    shellParses(NODE_STATUS_SCRIPT);
    shellParses(METADATA_GUARD_SCRIPT);
    shellParses(rebootScript());
  });

  it('turn security updates on and keep automatic reboots off', () => {
    const script = nodeBaselineScript();
    expect(script).toContain('APT::Periodic::Unattended-Upgrade "1";');
    expect(script).toContain('Unattended-Upgrade::Automatic-Reboot "false";');
    expect(script).toContain(
      'systemctl enable --now apt-daily.timer apt-daily-upgrade.timer',
    );
  });

  it('bring the K3s admin kubeconfig to root only', () => {
    expect(nodeBaselineScript()).toContain(
      "sed -i 's/--write-kubeconfig-mode=644/--write-kubeconfig-mode=600/'",
    );
  });

  it('install the headers that follow the kernel only where DRBD is loaded', () => {
    const script = nodeBaselineScript();
    expect(script).toContain("grep -q '^drbd ' /proc/modules");
    expect(script).toContain('KFLAVOUR="linux-headers-${KREL##*-}"');
  });

  it('keep pods, and only pods, away from the metadata service of every provider', () => {
    expect(METADATA_GUARD_SCRIPT).toContain(
      'iptables -t raw -I PREROUTING 1 -s 10.42.0.0/16 -d 169.254.0.0/16 -j DROP',
    );
    expect(METADATA_GUARD_SCRIPT).not.toContain('iptables -I FORWARD');
    expect(METADATA_GUARD_SCRIPT).toContain(
      'iptables -D FORWARD -s 10.42.0.0/16 -d 169.254.169.254/32 -j DROP',
    );
    expect(METADATA_GUARD_SCRIPT).toContain(
      'iptables -t raw -D PREROUTING -s 10.42.0.0/16 -d 169.254.169.254/32 -j DROP',
    );
    expect(nodeBaselineScript()).toContain('flui-metadata-guard.timer');
  });

  it('keep pods away from what Azure tells its agent, and leave its resolver', () => {
    const run = (present: boolean) =>
      execFileSync(
        'sh',
        [
          '-c',
          `iptables() { case " $* " in *" -C "*) return ${present ? 0 : 1};; *" -I "*) echo "$*";; esac; }\n${METADATA_GUARD_SCRIPT}`,
        ],
        { encoding: 'utf8' },
      );
    const added = run(false);
    for (const port of [80, 32526]) {
      const drop = `1 -s 10.42.0.0/16 -d 168.63.129.16/32 -p tcp --dport ${port} -j DROP`;
      expect(added).toContain(`-t raw -I PREROUTING ${drop}`);
      expect(added).toContain(`-t mangle -I FORWARD ${drop}`);
    }
    expect(added).not.toContain('--dport 53');
    expect(run(true)).toBe('');
  });

  it('reboot only when an update asked for it', () => {
    expect(rebootScript()).toMatch(
      /if \[ -f \/run\/reboot-required \]; then[\s\S]*systemctl reboot/,
    );
  });
});

describe('the baseline plan', () => {
  const now = new Date('2026-12-02T10:00:00Z');

  it('runs on every node without cordoning or draining it', () => {
    const plan = docsOf(baselineManifest(now)).find((d) => d.kind === 'Plan')!;
    expect(plan.metadata.name).toBe(BASELINE_PLAN);
    expect(plan.spec.cordon).toBeUndefined();
    expect(plan.spec.drain).toBeUndefined();
    expect(plan.spec.tolerations).toEqual([{ operator: 'Exists' }]);
    expect(plan.spec.upgrade.image).toMatch(/@sha256:[a-f0-9]{64}$/);
    expect(plan.spec.upgrade.command).toEqual(['chroot', '/host']);
  });

  it('runs again each day and whenever the script changes', () => {
    const script = nodeBaselineScript();
    expect(baselineVersion(script, now)).not.toBe(
      baselineVersion(script, new Date('2026-12-03T10:00:00Z')),
    );
    expect(baselineVersion(script, now)).not.toBe(
      baselineVersion(`${script}\n`, now),
    );
  });

  it('runs again when a choice goes back to what it was a moment ago', () => {
    const version = (chosenAt?: number) =>
      docsOf(
        baselineManifest(now, {
          securityUpdates: true,
          serverIsolation: true,
          chosenAt,
        }),
      ).find((d) => d.kind === 'Plan')!.spec.version;
    expect(version(1_798_450_000)).not.toBe(version(1_798_450_060));
    expect(version(1_798_450_000)).toBe(version(1_798_450_000));
    expect(version()).toMatch(/^[a-f0-9]{12}-20261202$/);
  });
});

describe('the reboot plans', () => {
  const docs = docsOf(rebootManifest(new Date('2026-12-02T10:00:00Z')));
  const plan = (name: string) => docs.find((d) => d.metadata.name === name)!;

  it('cordon a server and never drain it', () => {
    const server = plan(REBOOT_SERVER_PLAN);
    expect(server.spec.cordon).toBe(true);
    expect(server.spec.drain).toBeUndefined();
  });

  it('drain an agent within a bounded time', () => {
    expect(plan(REBOOT_AGENT_PLAN).spec.drain).toMatchObject({
      ignoreDaemonSets: true,
      timeout: '15m',
    });
  });

  it('reboot one node of the cluster at a time, and only nodes Flui marked', () => {
    for (const name of [REBOOT_SERVER_PLAN, REBOOT_AGENT_PLAN]) {
      const p = plan(name);
      expect(p.spec.concurrency).toBe(1);
      expect(p.spec.exclusive).toBe(true);
      expect(p.spec.nodeSelector.matchExpressions).toContainEqual({
        key: REBOOT_LABEL,
        operator: 'In',
        values: ['true'],
      });
    }
  });
});

describe('a reboot round', () => {
  const node = (over: Partial<NodeRebootView>): NodeRebootView => ({
    name: 'n1',
    rebootRequired: false,
    marked: false,
    unschedulable: false,
    wasSchedulable: null,
    ...over,
  });

  it('does nothing when no node waits for a reboot', () => {
    expect(
      rebootRound({
        windowOpen: true,
        otherUpgradeRunning: false,
        nodes: [node({})],
      }),
    ).toEqual({ steps: [], plans: false });
  });

  it('marks a waiting node and runs the plans inside the window', () => {
    expect(
      rebootRound({
        windowOpen: true,
        otherUpgradeRunning: false,
        nodes: [node({ rebootRequired: true })],
      }),
    ).toEqual({
      steps: [{ kind: 'mark', node: 'n1', wasSchedulable: true }],
      plans: true,
    });
  });

  it('waits for the window, and leaves the node alone meanwhile', () => {
    expect(
      rebootRound({
        windowOpen: false,
        otherUpgradeRunning: false,
        nodes: [node({ rebootRequired: true })],
      }),
    ).toEqual({ steps: [], plans: false });
  });

  it('stands aside while another upgrade runs on the cluster', () => {
    expect(
      rebootRound({
        windowOpen: true,
        otherUpgradeRunning: true,
        nodes: [node({ rebootRequired: true })],
      }).plans,
    ).toBe(false);
  });

  it('unmarks a node once it rebooted', () => {
    expect(
      rebootRound({
        windowOpen: true,
        otherUpgradeRunning: false,
        nodes: [node({ marked: true, wasSchedulable: true })],
      }).steps,
    ).toEqual([{ kind: 'unmark', node: 'n1' }]);
  });

  it('puts back a node the closed window left cordoned, if it was schedulable before', () => {
    expect(
      rebootRound({
        windowOpen: false,
        otherUpgradeRunning: false,
        nodes: [
          node({
            name: 'a',
            rebootRequired: true,
            marked: true,
            unschedulable: true,
            wasSchedulable: true,
          }),
          node({
            name: 'b',
            rebootRequired: true,
            marked: true,
            unschedulable: true,
            wasSchedulable: false,
          }),
        ],
      }).steps,
    ).toEqual([{ kind: 'uncordon', node: 'a' }]);
  });
});

describe('the switch for the operating system updates', () => {
  it('writes them off on the node and changes the plan, so every node hears of it', () => {
    const on = nodeBaselineScript();
    const off = nodeBaselineScript({ securityUpdates: false });
    expect(on).toContain('APT::Periodic::Unattended-Upgrade "1";');
    expect(off).toContain('APT::Periodic::Unattended-Upgrade "0";');
    expect(off).toContain("off, by the cluster owner's choice");
    const now = new Date('2026-12-02T10:00:00Z');
    expect(baselineVersion(off, now)).not.toBe(baselineVersion(on, now));
  });

  it('publishes since when a node waits and for how many packages', () => {
    expect(NODE_STATUS_SCRIPT).toContain(
      'flui_node_reboot_required_since_seconds $since',
    );
    expect(NODE_STATUS_SCRIPT).toContain('flui_node_reboot_packages $packages');
    expect(NODE_STATUS_SCRIPT).toContain('Unattended-Upgrade "1"');
  });
});

describe('the reboot state of a node', () => {
  it('reads the mark, the reboot flag and whether it was schedulable', () => {
    const node = {
      metadata: {
        name: 'n1',
        labels: { 'flui.cloud/reboot-required': 'true' },
        annotations: { 'flui.cloud/reboot-was-schedulable': 'false' },
      },
      spec: { unschedulable: true },
    };
    expect(nodeRebootView(node, new Set(['n1']))).toEqual({
      name: 'n1',
      rebootRequired: true,
      marked: true,
      unschedulable: true,
      wasSchedulable: false,
    });
    expect(nodeRebootView({ metadata: { name: 'n2' } }, new Set())).toEqual({
      name: 'n2',
      rebootRequired: false,
      marked: false,
      unschedulable: false,
      wasSchedulable: null,
    });
  });
});
