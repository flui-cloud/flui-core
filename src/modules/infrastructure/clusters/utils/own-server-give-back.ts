import {
  REPLICATED_POOL_FILE,
  REPLICATED_VOLUME_GROUP,
} from '../../../replicated-volumes/replicated-volumes.constants';
import {
  ISOLATION_RULE_REMOVAL,
  ISOLATION_UNITS,
} from '../../../node-maintenance/server-isolation.core';
import { FLUI_K3S_SETTINGS_REMOVAL } from './join-tokens.util';

export const GIVE_BACK_MARK = {
  notRoot: 'FLUI_GIVE_BACK_NOT_ROOT',
  done: 'FLUI_SERVER_GIVEN_BACK',
  incomplete: 'FLUI_GIVE_BACK_INCOMPLETE',
  keysOnlyKept: 'FLUI_GIVE_BACK_PASSWORD_RULE_KEPT',
} as const;

const FLUI_UNITS = [
  'flui-node-status.timer',
  'flui-node-status.service',
  'flui-metadata-guard.timer',
  'flui-metadata-guard.service',
  ...ISOLATION_UNITS,
  'flui-local-direct-io.service',
  'flui-replicated-pool.service',
  'flui-firewall.service',
  'vector.service',
  'node-exporter.service',
];

const FLUI_DATA = '/var/lib/flui';

const CA_TRUST =
  '^[[:space:]]*TrustedUserCAKeys[[:space:]]+/etc/ssh/trusted_user_ca_keys[[:space:]]*$';

/**
 * Takes off a server everything Flui put there to run a cluster on it, and
 * Flui's own way in last. Safe to run again, and on a server Flui only half
 * installed. What was the person's stays: their keys, their users, the
 * packages, and Flui's rule that keeps SSH to keys, which they chose.
 */
export function ownServerGiveBackScript(): string {
  return `#!/bin/sh
if [ "$(id -u)" -ne 0 ]; then echo ${GIVE_BACK_MARK.notRoot}; exit 0; fi
say() { echo "[Flui] $*"; }
left=""

say "Removing the cluster software and everything running on it"
for u in k3s-uninstall.sh k3s-agent-uninstall.sh; do
  if [ -x "/usr/local/bin/$u" ]; then "/usr/local/bin/$u" >/dev/null 2>&1; fi
done
if command -v k3s >/dev/null 2>&1 || [ -d /var/lib/rancher/k3s ]; then
  left="$left cluster-software"
else
  rm -rf /etc/rancher/node
  rmdir /var/lib/rancher >/dev/null 2>&1
fi
${FLUI_K3S_SETTINGS_REMOVAL.join('\n')}

say "Stopping Flui's services and the Flui network"
for u in ${FLUI_UNITS.join(' ')}; do
  systemctl disable --now "$u" >/dev/null 2>&1
  rm -f "/etc/systemd/system/$u"
done
systemctl disable --now wg-quick@flui0 >/dev/null 2>&1
ip link delete flui0 >/dev/null 2>&1
rm -f /etc/wireguard/flui0.conf /etc/wireguard/flui0.conf.new /etc/wireguard/flui0.key /etc/wireguard/flui0.pub
rm -f /etc/cron.d/flui-wg-reresolve /usr/local/sbin/flui-wg-reresolve /usr/local/sbin/flui-local-direct-io /usr/local/sbin/flui-replicated-pool
rm -rf /usr/local/lib/flui
${ISOLATION_RULE_REMOVAL}
systemctl daemon-reload >/dev/null 2>&1

say "Removing Flui's firewall"
nft delete table inet flui >/dev/null 2>&1
rm -rf /etc/flui

say "Removing the cluster's storage and its data"
flui_mounts() { awk '$2 ~ "^${FLUI_DATA}(/|$)" { print $2 }' /proc/mounts 2>/dev/null | sort -r; }
nfs_client=""
if grep -qE '^[^#[:space:]]+[[:space:]]+${FLUI_DATA}/storage[[:space:]]+nfs' /etc/fstab 2>/dev/null; then nfs_client=1; fi
for m in $(flui_mounts); do umount -l "$m" >/dev/null 2>&1; done
if command -v vgchange >/dev/null 2>&1; then vgchange -an ${REPLICATED_VOLUME_GROUP} >/dev/null 2>&1; fi
for img in ${FLUI_DATA}/local.img ${REPLICATED_POOL_FILE}; do
  for dev in $(losetup -j "$img" 2>/dev/null | cut -d: -f1); do losetup -d "$dev" >/dev/null 2>&1; done
done
if [ -f /etc/fstab ] && awk '/^[[:space:]]*#/ { next } $2 ~ "^/var/lib/flui(/|$)" { found = 1 } END { exit !found }' /etc/fstab; then
  awk '/^[[:space:]]*#/ { print; next } $2 !~ "^/var/lib/flui(/|$)"' /etc/fstab > /etc/fstab.flui-new && cat /etc/fstab.flui-new > /etc/fstab
  rm -f /etc/fstab.flui-new
fi
if [ -f /etc/exports ] && grep -q '^/var/lib/flui/' /etc/exports; then
  grep -v '^/var/lib/flui/' /etc/exports > /etc/exports.flui-new
  cat /etc/exports.flui-new > /etc/exports
  rm -f /etc/exports.flui-new
  if grep -qvE '^[[:space:]]*(#|$)' /etc/exports; then
    exportfs -ra >/dev/null 2>&1
  else
    systemctl disable --now nfs-server >/dev/null 2>&1
  fi
fi
if [ -n "$nfs_client" ]; then systemctl disable --now cachefilesd >/dev/null 2>&1; fi
if [ -n "$(flui_mounts)" ]; then left="$left storage"; else rm -rf ${FLUI_DATA}; fi

say "Removing Flui's telemetry, tools and logs"
rm -rf /etc/vector /var/lib/vector /var/log/vector
rm -f /usr/local/bin/vector /usr/local/bin/node_exporter /usr/local/bin/helm /usr/local/bin/check-control-cluster.sh /usr/local/bin/diagnose-monitoring.sh
if id node_exporter >/dev/null 2>&1; then userdel node_exporter >/dev/null 2>&1; fi
if [ -f /etc/systemd/resolved.conf.d/99-flui-dns.conf ]; then
  rm -f /etc/systemd/resolved.conf.d/99-flui-dns.conf
  systemctl try-restart systemd-resolved >/dev/null 2>&1
fi
rm -f /etc/rancher/flui-resolv.conf
rmdir /etc/rancher >/dev/null 2>&1
rm -f /etc/apt/apt.conf.d/52flui-unattended-upgrades /etc/apt/apt.conf.d/99flui-archive
if [ -f /root/.kube/config ] && grep -q ':6443' /root/.kube/config; then
  rm -f /root/.kube/config
  rmdir /root/.kube >/dev/null 2>&1
fi
rm -rf /var/log/flui
rm -f /var/log/flui-*.log /var/log/flui-bootstrap-complete /var/log/k3s-*.log /var/log/k3s-master-ready /var/log/k3s-worker-ready /var/log/observability-health.json /var/log/observability-stack-ready
if [ -f /etc/fail2ban/jail.d/flui-trusted.local ]; then
  rm -f /etc/fail2ban/jail.d/flui-trusted.local
  fail2ban-client reload >/dev/null 2>&1
fi

say "Removing Flui's own way in"
cfg=/etc/ssh/sshd_config
if grep -qE '${CA_TRUST}' "$cfg" 2>/dev/null; then
  cp "$cfg" "$cfg.flui-before"
  grep -vE '${CA_TRUST}' "$cfg.flui-before" > "$cfg"
  sshd_bin=$(command -v sshd || echo /usr/sbin/sshd)
  if "$sshd_bin" -t >/dev/null 2>&1; then
    rm -f "$cfg.flui-before"
  else
    cat "$cfg.flui-before" > "$cfg"
    rm -f "$cfg.flui-before"
    left="$left flui-access"
  fi
fi
if ! grep -qE '${CA_TRUST}' "$cfg" 2>/dev/null; then
  rm -f /etc/ssh/trusted_user_ca_keys
  rm -rf /etc/ssh/flui-principals
fi
systemctl reload ssh >/dev/null 2>&1 || systemctl reload sshd >/dev/null 2>&1
if [ -f /etc/ssh/sshd_config.d/00-flui.conf ]; then echo ${GIVE_BACK_MARK.keysOnlyKept}; fi

if [ -n "$left" ]; then echo "${GIVE_BACK_MARK.incomplete}$left"; exit 0; fi
echo ${GIVE_BACK_MARK.done}
`;
}

/** One line that needs nothing but the server itself; `shell` is what runs the script there, `sh` when already root. */
export function ownServerGiveBackCommand(shell = 'sudo sh'): string {
  const encoded = Buffer.from(ownServerGiveBackScript(), 'utf8').toString(
    'base64',
  );
  return `echo '${encoded}' | base64 -d | ${shell}`;
}

export type GiveBackOutcome = 'given-back' | 'incomplete' | 'failed';

export interface GiveBackResult {
  outcome: GiveBackOutcome;
  problem?: string;
  /** What stayed on the server, by the script's own names; `flui-access` means Flui can still get in. */
  left?: string[];
  /** Flui's rule that keeps SSH to keys stayed, as the person chose it. */
  passwordRuleKept?: boolean;
}

const LEFT_BEHIND: Record<string, string> = {
  'cluster-software': 'the cluster software is still there',
  storage: `something is still mounted under ${FLUI_DATA}, so the cluster's data there was left in place`,
  'flui-access':
    'the server’s SSH rejected its configuration without Flui’s certificate line, so Flui left that line in place',
};

/** What the script's output says happened, in words for the person. */
export function giveBackResultOf(output: string): GiveBackResult {
  const passwordRuleKept = output.includes(GIVE_BACK_MARK.keysOnlyKept);
  if (output.includes(GIVE_BACK_MARK.notRoot)) {
    return {
      outcome: 'failed',
      problem: 'The command has to run as root, or through sudo.',
    };
  }
  if (output.includes(GIVE_BACK_MARK.done)) {
    return { outcome: 'given-back', passwordRuleKept };
  }
  const at = output.indexOf(GIVE_BACK_MARK.incomplete);
  if (at >= 0) {
    const left = output
      .slice(at + GIVE_BACK_MARK.incomplete.length)
      .split('\n')[0]
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    return {
      outcome: 'incomplete',
      problem: `Not everything came off: ${left.map((w) => LEFT_BEHIND[w] ?? w).join('; ')}.`,
      left,
      passwordRuleKept,
    };
  }
  return {
    outcome: 'failed',
    problem: 'The server did not finish; run the command again on it.',
  };
}
