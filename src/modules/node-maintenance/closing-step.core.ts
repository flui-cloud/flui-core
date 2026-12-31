/**
 * Lets the apps close before their server does. Without it the system stops
 * them all at once with everything else, a database that waits for its clients
 * is cut off halfway, and it has to repair itself at the next start. New nodes
 * get the same function from the bootstrap scripts (modules/closing.sh); keep
 * the two identical, byte for byte.
 */
export const CLOSING_SHELL = String.raw`flui_write_closing() {
  root=$1
  kubelet=$root/var/lib/rancher/k3s/agent/etc/kubelet.conf.d
  logind=$root/etc/systemd/logind.conf.d
  vector=$root/etc/systemd/system/vector.service.d
  mkdir -p "$kubelet" "$logind" "$vector"
  # Some providers cut the power a minute after they ask a server to close.
  printf 'apiVersion: kubelet.config.k8s.io/v1beta1\nkind: KubeletConfiguration\nshutdownGracePeriod: 40s\nshutdownGracePeriodCriticalPods: 10s\n' > "$kubelet/20-flui-closing.conf"
  # Named to be read last: Ubuntu's own file allows thirty seconds, and K3s
  # gives up on closing the apps when it is not allowed the time it asks for.
  printf '[Login]\nInhibitDelayMaxSec=45\n' > "$logind/zz-flui-closing.conf"
  printf '[Service]\nTimeoutStopSec=10\n' > "$vector/flui-closing.conf"
  systemctl daemon-reload >/dev/null 2>&1 || true
  systemctl kill -s HUP systemd-logind >/dev/null 2>&1 || true
}
`;

export const CLOSING_STEP = `${CLOSING_SHELL}
CLOSING_ROOT=\${FLUI_CLOSING_ROOT:-}
CLOSING=$CLOSING_ROOT/var/lib/rancher/k3s/agent/etc/kubelet.conf.d/20-flui-closing.conf
if [ ! -f "$CLOSING" ]; then
  flui_write_closing "$CLOSING_ROOT"
  log "apps close before their server from the next start of K3s"
fi
`;
