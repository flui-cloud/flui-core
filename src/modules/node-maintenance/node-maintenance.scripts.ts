import { createHash } from 'node:crypto';
import { POD_NETWORK } from '../infrastructure/clusters/constants';
import { CLOSING_STEP } from './closing-step.core';
import { FIRST_CONNECTIONS_STEP } from './first-connections-step.core';
import { K3S_RESTART_CHECK_SHELL } from './memory-protection.core';
import { PRIVATE_CARD_STEP } from './private-card-step.core';
import {
  ISOLATION_CHECK_SHELL,
  ISOLATION_METRIC,
  serverIsolationStep,
} from './server-isolation.core';

/**
 * Outside /var/lib/flui on purpose: the own-server install creates that one
 * readable by root alone, because the bootstrap and the join details pass
 * through it, and node_exporter runs as its own user.
 */
const NODE_EXPORTER_DIR = '/var/lib/node-exporter';
export const NODE_STATUS_DIR = `${NODE_EXPORTER_DIR}/textfile`;
const LEGACY_NODE_STATUS_DIR = '/var/lib/flui/node-exporter';
export const POD_CIDR = POD_NETWORK;

/**
 * Writes what the operating system says about the node where node_exporter
 * reads it: whether an installed update waits for a reboot, and whether
 * security updates install on their own. Runs from a timer on the host, so the
 * signal follows unattended upgrades instead of the daily baseline run.
 */
export const NODE_STATUS_SCRIPT = `#!/bin/sh
out=${NODE_STATUS_DIR}/flui_node.prom
tmp="$out.$$"
reboot=0
since=0
packages=0
if [ -f /run/reboot-required ]; then
  reboot=1
  since=$(stat -c %Y /run/reboot-required 2>/dev/null || echo 0)
  [ -f /run/reboot-required.pkgs ] && packages=$(sort -u /run/reboot-required.pkgs | grep -c .)
fi
${K3S_RESTART_CHECK_SHELL}updates=0
if systemctl is-enabled apt-daily-upgrade.timer >/dev/null 2>&1 && systemctl is-active apt-daily-upgrade.timer >/dev/null 2>&1 && grep -q 'Unattended-Upgrade "1"' /etc/apt/apt.conf.d/20auto-upgrades 2>/dev/null; then
  updates=1
fi
${ISOLATION_CHECK_SHELL}{
  echo '# HELP flui_node_reboot_required 1 when an installed update waits for a reboot.'
  echo '# TYPE flui_node_reboot_required gauge'
  echo "flui_node_reboot_required $reboot"
  echo '# HELP flui_node_reboot_required_since_seconds When the wait for a reboot began, as a Unix time; 0 when none waits.'
  echo '# TYPE flui_node_reboot_required_since_seconds gauge'
  echo "flui_node_reboot_required_since_seconds $since"
  echo '# HELP flui_node_reboot_packages How many packages ask for the reboot.'
  echo '# TYPE flui_node_reboot_packages gauge'
  echo "flui_node_reboot_packages $packages"
  echo '# HELP flui_node_security_updates_enabled 1 when the operating system installs security updates on its own.'
  echo '# TYPE flui_node_security_updates_enabled gauge'
  echo "flui_node_security_updates_enabled $updates"
  echo '# HELP flui_node_k3s_restart_required 1 when K3s runs without the memory protection written on its node.'
  echo '# TYPE flui_node_k3s_restart_required gauge'
  echo "flui_node_k3s_restart_required $k3s_restart"
  echo '# HELP flui_node_memory_protection 1 when Flui has written the memory kept for the system and K3s on the node.'
  echo '# TYPE flui_node_memory_protection gauge'
  echo "flui_node_memory_protection $memory_protection"
  echo '# HELP ${ISOLATION_METRIC} 1 when the pods of the node are kept apart over IPv6 too, 0 when not, 2 when ip6tables is missing, 3 when the pods have IPv6 addresses.'
  echo '# TYPE ${ISOLATION_METRIC} gauge'
  echo "${ISOLATION_METRIC} $server_isolation"
} > "$tmp" && chmod 644 "$tmp" && mv "$tmp" "$out"
`;

const LINK_LOCAL = '169.254.0.0/16';
/** Where Azure answers its agent on the server. Port 53 is left: it is also a
 * resolver. Dropped after translation too, since a Service may point at it. */
const AZURE_AGENT = { address: '168.63.129.16/32', ports: '80 32526' };

/**
 * Pods reach the provider's metadata service through the node, and it answers
 * with the node's user-data. The whole link-local range is dropped, because the
 * address differs by provider (169.254.42.42 on Scaleway, 169.254.169.254 on
 * most others) and a pod has no other reason to reach it. Dropped in the raw
 * table, before any forwarding rule: kube-router's chain heads FORWARD and
 * accepts the traffic of a pod no policy selects, so a drop anywhere below it
 * never sees a packet. Only the pod network is matched, so pods on the host
 * network (the platform's own) are unaffected, and a namespace's own policy
 * cannot reopen it. Reasserted by a timer, which also removes the narrower
 * rules older nodes still carry.
 */
export const METADATA_GUARD_SCRIPT = `#!/bin/sh
command -v iptables >/dev/null 2>&1 || exit 0
iptables -D FORWARD -s ${POD_CIDR} -d 169.254.169.254/32 -j DROP 2>/dev/null || true
iptables -t raw -D PREROUTING -s ${POD_CIDR} -d 169.254.169.254/32 -j DROP 2>/dev/null || true
iptables -t raw -C PREROUTING -s ${POD_CIDR} -d ${LINK_LOCAL} -j DROP 2>/dev/null ||
  iptables -t raw -I PREROUTING 1 -s ${POD_CIDR} -d ${LINK_LOCAL} -j DROP
for chain in "raw PREROUTING" "mangle FORWARD"; do
  for port in ${AZURE_AGENT.ports}; do
    set -- -s ${POD_CIDR} -d ${AZURE_AGENT.address} -p tcp --dport "$port" -j DROP
    iptables -t "\${chain% *}" -C "\${chain#* }" "$@" 2>/dev/null ||
      iptables -t "\${chain% *}" -I "\${chain#* }" 1 "$@"
  done
done
`;

/**
 * What every node of an existing cluster is brought to, idempotently, by a
 * daily run that never cordons or drains: security updates on with automatic
 * reboots off, the K3s admin kubeconfig readable by root only, kernel headers
 * that follow the kernel where DRBD is built, and the node status timer.
 */
export interface BaselineOptions {
  /** Off when the cluster's owner turned the operating system's updates off. */
  securityUpdates: boolean;
  /** Absent while nobody decided for this cluster: its nodes are left as they are. */
  serverIsolation?: boolean;
  /** When a person last changed one of these, in seconds. */
  chosenAt?: number;
}

/**
 * Puts IPv6 resolvers ahead of the IPv4 ones in the DNS file the install
 * wrote, on a node that reaches them. A server losing a few IPv4 packets loses
 * one lookup in thirty, and every lost lookup is an image download that fails.
 * Only the install's default resolvers are changed: a node whose owner opted
 * out has no such file, and one given resolvers of its own keeps them.
 */
export const IPV6_RESOLVERS_STEP = `DNS_PIN=\${FLUI_DNS_PIN:-/etc/systemd/resolved.conf.d/99-flui-dns.conf}
DNS6="2606:4700:4700::1111 2001:4860:4860::8888"
if [ -f "$DNS_PIN" ] && grep -qx 'DNS=1.1.1.1 8.8.8.8' "$DNS_PIN" \\
  && ip -6 route show default 2>/dev/null | grep -q . \\
  && command -v bash >/dev/null 2>&1 \\
  && { timeout 5 bash -c 'exec 3<>/dev/tcp/2606:4700:4700::1111/53' 2>/dev/null \\
    || timeout 5 bash -c 'exec 3<>/dev/tcp/2001:4860:4860::8888/53' 2>/dev/null; }; then
  awk -v first="$DNS6" '/^DNS=/ { sub(/^DNS=/, "DNS=" first " ") } { print }' "$DNS_PIN" > "$DNS_PIN.flui" \\
    && mv "$DNS_PIN.flui" "$DNS_PIN" \\
    && systemctl restart systemd-resolved \\
    && log "names resolve through IPv6 resolvers first"
fi
`;

/**
 * The shared storage comes back on its own. A security update restarts the
 * service, a server short of memory at that instant refuses it, and nothing
 * else starts it again: every app on it loses its files, and a new node waits
 * for it before it joins.
 */
export const SHARED_STORAGE_STEP = `EXPORTS=\${FLUI_EXPORTS:-/etc/exports}
NFS_DROPIN=\${FLUI_NFS_DROPIN:-/etc/systemd/system/nfs-server.service.d/10-flui-restart.conf}
if grep -q '^/var/lib/flui/storage ' "$EXPORTS" 2>/dev/null; then
  if [ ! -f "$NFS_DROPIN" ]; then
    mkdir -p "$(dirname "$NFS_DROPIN")"
    printf '[Unit]\\nStartLimitIntervalSec=0\\n[Service]\\nRestart=on-failure\\nRestartSec=30\\n' > "$NFS_DROPIN"
    systemctl daemon-reload
    log "shared storage starts again on its own after a failure"
  fi
  if ! systemctl is-active nfs-server >/dev/null 2>&1; then
    systemctl reset-failed nfs-server >/dev/null 2>&1 || true
    if systemctl start nfs-server >/dev/null 2>&1; then
      log "shared storage was stopped and is running again"
    else
      log "shared storage is stopped and could not be started"
    fi
  fi
fi
`;

export const DEFAULT_BASELINE: BaselineOptions = { securityUpdates: true };

export function nodeBaselineScript(
  options: BaselineOptions = DEFAULT_BASELINE,
): string {
  const unattended = options.securityUpdates ? '1' : '0';
  return `#!/bin/sh
set -u
log() { echo "[flui-node-baseline] $*"; }

if command -v apt-get >/dev/null 2>&1; then
  cat > /etc/apt/apt.conf.d/20auto-upgrades <<'CONF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "${unattended}";
CONF
  cat > /etc/apt/apt.conf.d/52flui-unattended-upgrades <<'CONF'
// Flui reboots nodes one at a time inside the maintenance window.
Unattended-Upgrade::Automatic-Reboot "false";
CONF
  systemctl unmask --runtime apt-daily.timer apt-daily-upgrade.timer >/dev/null 2>&1 || true
  systemctl unmask apt-daily.timer apt-daily-upgrade.timer >/dev/null 2>&1 || true
  if systemctl enable --now apt-daily.timer apt-daily-upgrade.timer >/dev/null 2>&1; then
    log "security updates ${options.securityUpdates ? 'on' : "off, by the cluster owner's choice"}"
  else
    log "could not turn security updates on"
  fi
fi

UNIT=/etc/systemd/system/k3s.service
if [ -f "$UNIT" ] && grep -q -- '--write-kubeconfig-mode=644' "$UNIT"; then
  sed -i 's/--write-kubeconfig-mode=644/--write-kubeconfig-mode=600/' "$UNIT"
  systemctl daemon-reload
  log "K3s writes its admin kubeconfig as 600 from its next start"
fi
[ -f /etc/rancher/k3s/k3s.yaml ] && chmod 600 /etc/rancher/k3s/k3s.yaml

KREL=$(uname -r)
if grep -q '^drbd ' /proc/modules 2>/dev/null && command -v apt-get >/dev/null 2>&1; then
  KFLAVOUR="linux-headers-\${KREL##*-}"
  if ! dpkg -s "$KFLAVOUR" >/dev/null 2>&1; then
    apt-get update -qq >/dev/null 2>&1 || true
    if DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "$KFLAVOUR" >/dev/null 2>&1; then
      log "installed $KFLAVOUR so the next kernel comes with its headers"
    else
      log "could not install $KFLAVOUR"
    fi
  fi
fi

${serverIsolationStep(options.serverIsolation)}
mkdir -p /usr/local/lib/flui ${NODE_STATUS_DIR}
chmod 755 ${NODE_EXPORTER_DIR} ${NODE_STATUS_DIR}
rm -f ${LEGACY_NODE_STATUS_DIR}/flui_node.prom
cat > /usr/local/lib/flui/node-status.sh <<'SCRIPT'
${NODE_STATUS_SCRIPT}SCRIPT
chmod 755 /usr/local/lib/flui/node-status.sh
cat > /etc/systemd/system/flui-node-status.service <<'UNIT'
[Unit]
Description=Flui node status for node_exporter

[Service]
Type=oneshot
ExecStart=/usr/local/lib/flui/node-status.sh
UNIT
cat > /etc/systemd/system/flui-node-status.timer <<'UNIT'
[Unit]
Description=Refresh the Flui node status

[Timer]
OnBootSec=2min
OnUnitActiveSec=15min

[Install]
WantedBy=timers.target
UNIT
systemctl daemon-reload
systemctl enable --now flui-node-status.timer >/dev/null 2>&1 || log "could not start the node status timer"
/usr/local/lib/flui/node-status.sh

cat > /usr/local/lib/flui/metadata-guard.sh <<'SCRIPT'
${METADATA_GUARD_SCRIPT}SCRIPT
chmod 755 /usr/local/lib/flui/metadata-guard.sh
cat > /etc/systemd/system/flui-metadata-guard.service <<'UNIT'
[Unit]
Description=Keep pods away from the provider metadata service
After=network-online.target

[Service]
Type=oneshot
ExecStart=/usr/local/lib/flui/metadata-guard.sh
UNIT
cat > /etc/systemd/system/flui-metadata-guard.timer <<'UNIT'
[Unit]
Description=Reassert the metadata service guard

[Timer]
OnBootSec=30s
OnUnitActiveSec=5min

[Install]
WantedBy=timers.target
UNIT
systemctl daemon-reload
systemctl enable --now flui-metadata-guard.timer >/dev/null 2>&1 || log "could not start the metadata guard"
/usr/local/lib/flui/metadata-guard.sh && log "pods cannot reach the metadata service"

${IPV6_RESOLVERS_STEP}
${SHARED_STORAGE_STEP}
${FIRST_CONNECTIONS_STEP}
${CLOSING_STEP}
${PRIVATE_CARD_STEP}
EXPORTER=/etc/systemd/system/node-exporter.service
if [ -f "$EXPORTER" ] && ! grep -qE -- '--collector.textfile.directory=${NODE_STATUS_DIR}( |$)' "$EXPORTER"; then
  if grep -q -- '--collector.textfile.directory=' "$EXPORTER"; then
    sed -i 's#--collector.textfile.directory=[^ ]*#--collector.textfile.directory=${NODE_STATUS_DIR}#' "$EXPORTER"
  else
    awk -v dir='${NODE_STATUS_DIR}' '/--web.listen-address=/ { print "    --collector.textfile.directory=" dir " \\\\" } { print }' "$EXPORTER" > "$EXPORTER.flui" && mv "$EXPORTER.flui" "$EXPORTER"
  fi
  systemctl daemon-reload
  systemctl restart node-exporter && log "node_exporter publishes the node status"
fi
exit 0
`;
}

/**
 * Reboots only when an installed update asked for it, and otherwise restarts
 * K3s when it still runs without the memory protection; a rerun afterwards
 * finds nothing to do. The containers keep running while K3s restarts.
 */
export function rebootScript(): string {
  return String.raw`#!/bin/sh
if [ -f /run/reboot-required ]; then
  echo "[flui-node-reboot] rebooting: $(cat /run/reboot-required.pkgs 2>/dev/null | tr '\n' ' ')"
  systemctl reboot
  sleep 600
  exit 1
fi
${K3S_RESTART_CHECK_SHELL}if [ "$k3s_restart" = 1 ]; then
  echo "[flui-node-reboot] restarting $unit to apply the memory protection"
  systemctl restart "$unit"
  exit 0
fi
echo "[flui-node-reboot] nothing waits for a reboot"
`;
}

export function scriptDigest(script: string): string {
  return createHash('sha256').update(script).digest('hex').slice(0, 12);
}

/**
 * Changes every day, so the baseline runs again and the node status stays fresh.
 * And at every choice: a job that ended is kept for 15 minutes, and one asked
 * for again within them, on, off and on, would not run until it goes.
 */
export function baselineVersion(
  script: string,
  now: Date,
  chosenAt?: number,
): string {
  const day = now.toISOString().slice(0, 10).replaceAll('-', '');
  return [scriptDigest(script), day, chosenAt].filter(Boolean).join('-');
}

/** One reboot round per day the window is open. */
export function rebootVersion(now: Date): string {
  return `reboot-${now.toISOString().slice(0, 10).replaceAll('-', '')}`;
}
