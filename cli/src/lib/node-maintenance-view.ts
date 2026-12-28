import chalk from 'chalk';
import type {
  NodeMaintenanceRow,
  NodeMaintenanceView,
} from 'src/modules/node-maintenance/node-status.core';

export function printNodeMaintenance(view: NodeMaintenanceView): void {
  const updates =
    view.securityUpdates === 'on'
      ? chalk.green('security updates on')
      : chalk.yellow('security updates off, by choice');
  console.log(`  ${updates}`);
  console.log(
    view.nextWindow
      ? `  next maintenance window: ${view.nextWindow}`
      : chalk.dim('  no maintenance window: Flui never reboots these nodes'),
  );
  const isolation = clusterIsolationLine(view);
  if (isolation) console.log(`  ${isolation}`);
  for (const n of view.nodes) {
    const state = rebootState(n);
    const own =
      n.securityUpdates === false
        ? chalk.yellow(' · updates off on the node')
        : '';
    const boot = n.lastBoot ? chalk.dim(` · last boot ${n.lastBoot}`) : '';
    console.log(`  ${n.name}  ${state}${own}${boot}`);
    const memory = memoryState(n);
    if (memory) console.log(`    ${memory}`);
    const isolated = view.serverIsolation && isolationState(n);
    if (isolated) console.log(`    ${isolated}`);
  }
}

/** Said from what the servers report; an API that predates it says nothing. */
export function clusterIsolationLine(view: NodeMaintenanceView): string | null {
  const isolation = view.serverIsolation;
  if (!isolation) return null;
  if (isolation.confirmed) {
    return chalk.green(
      'applications on the same server are kept apart, confirmed by every server',
    );
  }
  switch (isolation.choice) {
    case 'on':
      return chalk.yellow(
        'applications on the same server are to be kept apart, but not every server confirms it yet',
      );
    case 'off':
      return chalk.yellow(
        'applications on the same server can reach each other over IPv6, by choice; this includes guest areas and temporary instances',
      );
    default:
      return chalk.yellow(
        'applications on the same server can reach each other over IPv6, guest areas and temporary instances included; to stop it: flui env maintenance isolation on',
      );
  }
}

function isolationState(n: NodeMaintenanceRow): string | null {
  switch (n.serverIsolation) {
    case 'on':
      return chalk.green('applications here are kept apart over IPv6');
    case 'off':
      return chalk.yellow('applications here reach each other over IPv6');
    case 'no_tool':
      return chalk.yellow(
        'applications here reach each other over IPv6: the server has no ip6tables to stop it with',
      );
    case 'pods_have_ipv6':
      return chalk.yellow(
        'applications here use IPv6 addresses, so their IPv6 traffic is left as it is',
      );
    default:
      return null;
  }
}

function memoryState(n: NodeMaintenanceRow): string | null {
  switch (n.memoryProtection) {
    case 'on':
      return chalk.green('memory kept for the system and K3s');
    case 'restart':
      return chalk.yellow(
        'memory protection written, applied when K3s restarts in the maintenance window',
      );
    case 'off':
      return chalk.yellow(
        'no memory kept for the system and K3s yet: Flui writes it once the pods here leave room for it',
      );
    default:
      return null;
  }
}

function rebootState(n: NodeMaintenanceRow): string {
  if (n.rebootRequired === null) return chalk.dim('not reported yet');
  if (!n.rebootRequired) return chalk.green('up to date');
  const rebooting = n.marked ? ', rebooting in this window' : '';
  return chalk.yellow(
    `waits for a reboot since ${n.waitingSince ?? '?'} (${n.packages ?? '?'} packages)${rebooting}`,
  );
}
