/**
 * The addresses Flui reaches a node from, kept out of the node's SSH bans.
 *
 * Everything Flui does on a node over SSH (the kubeconfig, the host firewall,
 * the telemetry targets, `flui ssh` through the control) arrives from one of
 * the control's nodes. Three failed logins from any of them would let fail2ban
 * ban the control for an hour, and with it every one of those flows and every
 * person going through the bastion.
 */
export const FLUI_ACCESS_JAIL = '/etc/fail2ban/jail.d/flui-trusted.local';
export const FLUI_ACCESS_OK = 'FLUI_ACCESS_OK';
export const FLUI_ACCESS_UPDATED = 'FLUI_ACCESS_UPDATED';
export const FLUI_ACCESS_ABSENT = 'FLUI_ACCESS_ABSENT';

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;
const IPV6 = /^[0-9a-f:]+$/i;

export interface AccessSourceNode {
  ipAddress?: string | null;
  privateIp?: string | null;
}

export interface AccessSourceControl extends AccessSourceNode {
  masterIpAddress?: string | null;
  masterPrivateIp?: string | null;
  metadata?: Record<string, unknown> | null;
  nodes?: AccessSourceNode[];
}

/** Every address of every control node: public, private and on the Flui network. */
export function fluiAccessSources(
  control: AccessSourceControl | null | undefined,
  controlNetworkAddresses: string[] = [],
): string[] {
  if (!control) return [];
  const byosHost = (control.metadata as { byos?: { host?: string } } | null)
    ?.byos?.host;
  const candidates = [
    byosHost,
    control.masterIpAddress,
    control.masterPrivateIp,
    ...(control.nodes ?? []).flatMap((n) => [n.ipAddress, n.privateIp]),
    ...controlNetworkAddresses,
  ];
  const addresses = candidates
    .map((a) => a?.trim())
    .filter((a): a is string => !!a && (IPV4.test(a) || IPV6.test(a)));
  return [...new Set(addresses)].sort((a, b) => a.localeCompare(b));
}

/**
 * fail2ban reads `jail.d/*.local` after `jail.local`, so this file wins over
 * any `ignoreip` written before it; the `[sshd]` line wins over a jail that
 * sets its own.
 */
export function renderFluiAccessJail(sources: string[]): string {
  const ignore = ['127.0.0.1/8', '::1', ...sources].join(' ');
  return [
    '# Written by Flui: the addresses Flui reaches this server from are never banned.',
    '[DEFAULT]',
    `ignoreip = ${ignore}`,
    '',
    '[sshd]',
    `ignoreip = ${ignore}`,
    '',
  ].join('\n');
}

/**
 * For the boot script: written before fail2ban is installed, so it is in place
 * from the first ban fail2ban could make.
 */
export function fluiAccessBootBlock(sources: string[]): string {
  if (!sources.length) return '';
  const b64 = Buffer.from(renderFluiAccessJail(sources), 'utf-8').toString(
    'base64',
  );
  return `
mkdir -p /etc/fail2ban/jail.d
echo '${b64}' | base64 -d > ${FLUI_ACCESS_JAIL}
chmod 644 ${FLUI_ACCESS_JAIL}
fail2ban-client reload >/dev/null 2>&1 || true
`;
}

/**
 * For a node already running: writes the file only when it differs, reloads
 * fail2ban, and lifts a ban already standing on one of Flui's addresses.
 */
export function buildFluiAccessScript(sources: string[]): string {
  const b64 = Buffer.from(renderFluiAccessJail(sources), 'utf-8').toString(
    'base64',
  );
  const unban = sources
    .map((s) => `fail2ban-client unban ${s} >/dev/null 2>&1 || true`)
    .join('\n');
  return [
    'set -e',
    `F=${FLUI_ACCESS_JAIL}`,
    `if [ ! -d /etc/fail2ban ]; then echo ${FLUI_ACCESS_ABSENT}; echo ${FLUI_ACCESS_OK}; exit 0; fi`,
    'mkdir -p /etc/fail2ban/jail.d',
    `echo '${b64}' | base64 -d > "$F.new"`,
    `if [ -f "$F" ] && cmp -s "$F.new" "$F"; then rm -f "$F.new"; echo ${FLUI_ACCESS_OK}; exit 0; fi`,
    'mv "$F.new" "$F"',
    'chmod 644 "$F"',
    'fail2ban-client reload >/dev/null 2>&1 || systemctl reload fail2ban >/dev/null 2>&1 || true',
    unban,
    `echo ${FLUI_ACCESS_UPDATED}`,
    `echo ${FLUI_ACCESS_OK}`,
  ]
    .filter(Boolean)
    .join('\n');
}
