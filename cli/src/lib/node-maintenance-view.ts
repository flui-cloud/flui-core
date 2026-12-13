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
