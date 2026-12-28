const CONFIG_DIR = '/etc/rancher/k3s/config.yaml.d';
const AGENT_TOKEN_FILE = `${CONFIG_DIR}/20-flui-agent-token.yaml`;

/**
 * Leaves the token workers join with where K3s reads it, from the exported
 * `K3S_AGENT_TOKEN`. Flui writes it instead of the downloaded installer, so a
 * server knows the token whatever release that installer comes from.
 */
export const AGENT_TOKEN_SETUP = String.raw`mkdir -p ${CONFIG_DIR}
(umask 077; printf 'agent-token: "%s"\n' "$K3S_AGENT_TOKEN" > ${AGENT_TOKEN_FILE})`;

/**
 * A server that was once part of another cluster can still hold its token: an
 * agent does not start with it there, and a first server would ask its workers
 * for a token nobody has.
 */
export const AGENT_TOKEN_CLEAR = `rm -f ${AGENT_TOKEN_FILE}`;

/** Takes Flui's own settings away from K3s, and nothing a person put beside them. */
export const FLUI_K3S_SETTINGS_REMOVAL = [
  `rm -f ${CONFIG_DIR}/[0-9][0-9]-flui-*.yaml`,
  `rmdir ${CONFIG_DIR} /etc/rancher/k3s 2>/dev/null || true`,
];

export interface JoinTokens {
  k3sToken: string;
  /** Only for a server, which has to accept the workers that present it. */
  k3sAgentToken?: string;
}

/** A cluster without a token for its workers hands them the servers' one, as it always did. */
export function joinTokensOf(
  cluster: {
    k3sTokenEncrypted: string;
    k3sAgentTokenEncrypted?: string | null;
  },
  role: 'agent' | 'server',
  decrypt: (sealed: string) => string,
): JoinTokens {
  if (!cluster.k3sAgentTokenEncrypted) {
    return { k3sToken: decrypt(cluster.k3sTokenEncrypted) };
  }
  const agentToken = decrypt(cluster.k3sAgentTokenEncrypted);
  return role === 'agent'
    ? { k3sToken: agentToken }
    : {
        k3sToken: decrypt(cluster.k3sTokenEncrypted),
        k3sAgentToken: agentToken,
      };
}
