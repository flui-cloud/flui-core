/**
 * Pods answer each other, the proxy, the kubelet and the Kubernetes API of
 * their own server on IPv6 addresses every interface gives itself (fe80::). No
 * network policy sees that traffic, so without this rule the rules of a space
 * end where another pod of the same server begins. Dropped in the raw table,
 * before anything else can accept it, and only as it comes from the pods: the
 * server's own IPv6 is untouched, and Flui gives pods IPv4 addresses alone.
 *
 * Skipped on a server whose pods have IPv6 addresses, where it would cut them
 * off. Bridged traffic reaches ip6tables only with the bridge setting on.
 */
const RULE = 'PREROUTING -i cni0 -j DROP';
const FLANNEL_CONFIG = '/var/lib/rancher/k3s/agent/etc/flannel/net-conf.json';

/** What a server reports, as it finds it and not as it was asked. */
export const ISOLATION_STATE = {
  open: 0,
  closed: 1,
  noTool: 2,
  podsHaveIpv6: 3,
} as const;

export const ISOLATION_METRIC = 'flui_node_server_isolation';

/** Sets `server_isolation` to one of `ISOLATION_STATE`, reading only. */
export const ISOLATION_CHECK_SHELL = `flui_server_isolation() {
  server_isolation=0
  if [ ! -e /proc/net/if_inet6 ]; then
    server_isolation=1
  elif grep -q '"EnableIPv6": *true' ${FLANNEL_CONFIG} 2>/dev/null || ip -6 addr show dev cni0 scope global 2>/dev/null | grep -q inet6; then
    server_isolation=3
  elif ! command -v ip6tables >/dev/null 2>&1; then
    server_isolation=2
  elif [ "$(ip6tables -w 10 -t raw -S PREROUTING 2>/dev/null | sed -n 2p)" = '-A ${RULE}' ] && [ "$(cat /proc/sys/net/bridge/bridge-nf-call-ip6tables 2>/dev/null)" = 1 ]; then
    server_isolation=1
  fi
}
flui_server_isolation
`;

const DROP_RULE = `while ip6tables -w 10 -t raw -D ${RULE} 2>/dev/null; do :; done`;

export const ISOLATION_GUARD_SCRIPT = `#!/bin/sh
${ISOLATION_CHECK_SHELL}case $server_isolation in
  1) exit 0 ;;
  2)
    echo 'ip6tables is not installed, so the pods of this server still reach each other over IPv6' >&2
    exit 1
    ;;
  3)
    ${DROP_RULE}
    echo 'the pods of this server have IPv6 addresses, so their IPv6 traffic is left as it is'
    exit 0
    ;;
esac
modprobe br_netfilter 2>/dev/null
echo 1 > /proc/sys/net/bridge/bridge-nf-call-ip6tables 2>/dev/null
${DROP_RULE}
ip6tables -w 10 -t raw -I PREROUTING 1 -i cni0 -j DROP
flui_server_isolation
[ "$server_isolation" = 1 ] && exit 0
echo 'the pods of this server still reach each other over IPv6: the rule could not be written' >&2
exit 1
`;

export const ISOLATION_SERVICE_UNIT = `[Unit]
Description=Keep the pods of this server apart over IPv6
After=nftables.service netfilter-persistent.service ufw.service firewalld.service
Before=k3s.service k3s-agent.service

[Service]
Type=oneshot
ExecStart=/usr/local/lib/flui/server-isolation.sh

[Install]
WantedBy=multi-user.target
`;

export const ISOLATION_TIMER_UNIT = `[Unit]
Description=Reassert that the pods of this server are kept apart over IPv6

[Timer]
OnBootSec=30s
OnUnitActiveSec=1min

[Install]
WantedBy=timers.target
`;

export const ISOLATION_UNITS = [
  'flui-server-isolation.timer',
  'flui-server-isolation.service',
];

/** Takes the rule off once its timer no longer puts it back. */
export const ISOLATION_RULE_REMOVAL = `if command -v ip6tables >/dev/null 2>&1; then ${DROP_RULE}; fi`;

const INSTALL_STEP = `mkdir -p /usr/local/lib/flui
cat > /usr/local/lib/flui/server-isolation.sh <<'SCRIPT'
${ISOLATION_GUARD_SCRIPT}SCRIPT
chmod 755 /usr/local/lib/flui/server-isolation.sh
cat > /etc/systemd/system/flui-server-isolation.service <<'UNIT'
${ISOLATION_SERVICE_UNIT}UNIT
cat > /etc/systemd/system/flui-server-isolation.timer <<'UNIT'
${ISOLATION_TIMER_UNIT}UNIT
systemctl daemon-reload
systemctl enable flui-server-isolation.service >/dev/null 2>&1 || log "server isolation would not start with the server"
systemctl enable --now flui-server-isolation.timer >/dev/null 2>&1 || log "could not start the timer of the server isolation"
if said=$(/usr/local/lib/flui/server-isolation.sh 2>&1); then
  log "server isolation: \${said:-on}"
else
  log "server isolation is NOT on: \${said:-the rule could not be written}"
fi
`;

/**
 * What bootstrap-scripts keeps as modules/server-isolation.sh, so a new server
 * has the rule before its first pod. Keep the two identical, byte for byte.
 */
export function serverIsolationModule(): string {
  return `#!/bin/bash
# Keeps the pods of a server apart over IPv6, where no network policy reaches.
# Rendered by flui-core (src/modules/node-maintenance/server-isolation.core.ts),
# which writes the same files on servers installed before this module, when the
# cluster's owner asks; keep the two identical, byte for byte.

# Before K3s starts, so no pod ever runs without it.
flui_install_server_isolation() {
${INSTALL_STEP}}
`;
}

const REMOVE_STEP = `if [ -e /usr/local/lib/flui/server-isolation.sh ] || [ -e /etc/systemd/system/flui-server-isolation.timer ]; then
  systemctl disable --now ${ISOLATION_UNITS.join(' ')} >/dev/null 2>&1
  rm -f ${ISOLATION_UNITS.map((u) => `/etc/systemd/system/${u}`).join(' ')} /usr/local/lib/flui/server-isolation.sh
  systemctl daemon-reload
  ${ISOLATION_RULE_REMOVAL}
  log "server isolation off, by the cluster owner's choice"
fi
`;

/**
 * Nothing at all on a cluster nobody decided for: a server that ran without
 * the rule keeps running without it until a person turns it on.
 */
export function serverIsolationStep(wanted: boolean | undefined): string {
  if (wanted === undefined) return '';
  return wanted ? INSTALL_STEP : REMOVE_STEP;
}

/** What the cluster's owner decided; absent on every cluster older than the choice. */
export function serverIsolationChoice(
  metadata: Record<string, unknown> | null | undefined,
): boolean | undefined {
  const choice = metadata?.serverIsolation;
  if (choice === 'on') return true;
  return choice === 'off' ? false : undefined;
}

/** What a new server's boot script reads, so it follows the cluster it joins. */
export function serverIsolationEnv(wanted: boolean | undefined): {
  FLUI_SERVER_ISOLATION: string;
} {
  return { FLUI_SERVER_ISOLATION: wanted ? 'on' : '' };
}

export type ServerIsolation = 'on' | 'off' | 'no_tool' | 'pods_have_ipv6';

const REPORTED: Record<number, ServerIsolation> = {
  [ISOLATION_STATE.open]: 'off',
  [ISOLATION_STATE.closed]: 'on',
  [ISOLATION_STATE.noTool]: 'no_tool',
  [ISOLATION_STATE.podsHaveIpv6]: 'pods_have_ipv6',
};

/** null while the server has not reported. */
export function reportedIsolation(
  sample: number | undefined,
): ServerIsolation | null {
  return sample === undefined ? null : (REPORTED[sample] ?? null);
}

/** Only when every server of the cluster says so itself. */
export function isIsolated(
  servers: string[],
  samples: Record<string, number>,
): boolean {
  return (
    servers.length > 0 &&
    servers.every((name) => samples[name] === ISOLATION_STATE.closed)
  );
}

export type IsolationAnswer = 'on' | 'off' | 'unknown';

/** 'unknown' while a server has not reported and none says it is open. */
export function isolationOf(
  servers: string[],
  samples: Record<string, number>,
): IsolationAnswer {
  if (isIsolated(servers, samples)) return 'on';
  return servers.some(
    (name) =>
      samples[name] !== undefined && samples[name] !== ISOLATION_STATE.closed,
  )
    ? 'off'
    : 'unknown';
}
