export const FORGET_UNANSWERED_AFTER_S = 5;

/**
 * An app that starts a moment before K3s has written the addresses of its
 * services sends its first connection to where a service used to be. Every
 * retry renews that memory for two minutes, the kernel's default, so an app
 * waits up to five minutes for a database that is already running. Forgetting
 * an unanswered attempt sooner lets a retry find the right address.
 */
export const FIRST_CONNECTIONS_STEP = `CT_MODULE=\${FLUI_CT_MODULE:-/etc/modules-load.d/flui-connections.conf}
CT_SYSCTL=\${FLUI_CT_SYSCTL:-/etc/sysctl.d/98-flui-connections.conf}
CT_SETTING="net.netfilter.nf_conntrack_tcp_timeout_syn_sent = ${FORGET_UNANSWERED_AFTER_S}"
if ! grep -qx "$CT_SETTING" "$CT_SYSCTL" 2>/dev/null; then
  echo nf_conntrack > "$CT_MODULE"
  echo "$CT_SETTING" > "$CT_SYSCTL"
  modprobe nf_conntrack 2>/dev/null || true
  if sysctl -q -p "$CT_SYSCTL" >/dev/null 2>&1; then
    log "apps reach their services sooner after a restart"
  else
    log "the wait for unanswered connections changes at the next restart"
  fi
fi
`;
