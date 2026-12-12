import { buildSystemNipHostname } from '../../../dns/utils/nip-hostname.util';

export const BYOS_INSTALL_LOG = '/var/log/flui-install.log';
/** The line the install wrapper writes to that log when the bootstrap fails. */
export const BYOS_INSTALL_STOPPED = 'The installation stopped with code';

function originOf(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' ? url.origin : null;
  } catch {
    return null;
  }
}

const PRIVATE_V4 = /^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.)/;

/**
 * Where a machine the operator owns reaches this installation's API to fetch
 * what it installs. The API's own public address first: a workload on a host
 * of its own has no API of its own, so the address of its master answers
 * nothing.
 */
export function byosInstallBaseUrl(
  env: NodeJS.ProcessEnv,
  fallback: { masterIp: string; nipHostnameToken?: string | null } | null,
): string | null {
  const override = env.FLUI_PUBLIC_JOIN_BASE_URL?.trim();
  if (override) return override.replace(/\/$/, '');
  const api = originOf(env.API_BASE_URL);
  if (api) return api;
  if (!fallback) return null;
  return `https://${buildSystemNipHostname('api', fallback.masterIp, fallback.nipHostnameToken)}`;
}

/**
 * The network nodes of a cluster on the operator's own machines trust one
 * another on. The network Flui built for the cluster when it has one; the /24
 * around a private master address otherwise, which is a LAN. Never the /24
 * around a public address: on a rented server that is the provider's other
 * customers.
 */
export function byosNodeNetwork(
  fluiNetwork: string | null | undefined,
  masterIp: string | null | undefined,
): string | undefined {
  if (fluiNetwork) return fluiNetwork;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.\d{1,3}$/.exec(
    masterIp?.trim() ?? '',
  );
  if (!m || !PRIVATE_V4.test(masterIp!.trim())) return undefined;
  return `${m[1]}.${m[2]}.${m[3]}.0/24`;
}

const esc = (s: string): string => s.replaceAll("'", String.raw`'\''`);

export function byosInstallCommand(url: string, insecure: boolean): string {
  const k = insecure ? '-k ' : '';
  return `curl ${k}-fsSL --retry 20 --retry-delay 6 --retry-all-errors "${url}" | sudo bash`;
}

/** The same command, run from the person's own computer over their SSH access to the server. */
export function byosRemoteInstallCommand(
  command: string,
  host: string,
  user = 'root',
): string {
  const remote =
    user === 'root' ? command.replace(/\|\s*sudo bash\s*$/, '| bash') : command;
  return `ssh ${user}@${host} '${esc(remote)}'`;
}

export interface DetachedInstall {
  script: string;
  unit: 'flui-bootstrap' | 'flui-join';
  role: 'master' | 'worker';
  /** Called once the bootstrap has finished, with the node's name and address. */
  complete?: {
    url: string;
    serverName: string;
    privateIp: string | null;
    insecure: boolean;
  };
}

/**
 * What `curl … | sudo bash` runs on the operator's machine. It checks the
 * machine, then hands the bootstrap to systemd and returns: an install takes
 * minutes, and an SSH session that drops halfway must not take it down. The
 * log goes to one file, which the API reads while it waits.
 */
export function renderDetachedInstall(p: DetachedInstall): string {
  const b64 = Buffer.from(p.script, 'utf-8').toString('base64');
  const k = p.complete?.insecure ? '-k ' : '';
  const callback = p.complete
    ? `curl ${k}-fsS -X POST '${esc(p.complete.url)}' -H 'Content-Type: application/json' -d '{"serverName":"${esc(p.complete.serverName)}","privateIp":"${esc(p.complete.privateIp ?? '')}"}' || echo '[Flui] Could not tell the control plane this node joined; it will still be found.'`
    : 'true';
  const runner = `/var/lib/flui/${p.unit}.sh`;
  return `#!/bin/bash
set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then
  echo "[Flui] Run this as root: … | sudo bash" >&2
  exit 1
fi

. /etc/os-release 2>/dev/null || true
case "\${ID:-}:\${VERSION_ID:-}" in
  ubuntu:22.04 | ubuntu:24.04) ;;
  *) echo "[Flui] Warning: Flui installs on Ubuntu 22.04 or 24.04; this is \${PRETTY_NAME:-an unknown system}." >&2 ;;
esac

if command -v k3s >/dev/null 2>&1 || [ -d /var/lib/rancher/k3s ]; then
  echo "[Flui] K3s is already on this machine. Flui installs on a clean one: reinstall the operating system first." >&2
  exit 1
fi

mem_mb=$(( $(grep MemTotal /proc/meminfo | tr -dc 0-9) / 1024 ))
if [ "$mem_mb" -lt 1800 ]; then
  echo "[Flui] This machine has \${mem_mb} MB of memory; a node needs at least 2 GB." >&2
  exit 1
fi

for other in docker podman; do
  if command -v "$other" >/dev/null 2>&1; then
    echo "[Flui] Warning: $other is installed. Its networks and containers stay on the machine beside the cluster; a clean operating system is safer." >&2
  fi
done

if systemctl is-active --quiet ${p.unit} 2>/dev/null; then
  echo "[Flui] An installation is already running here. Follow it with: tail -f ${BYOS_INSTALL_LOG}"
  exit 0
fi
systemctl reset-failed ${p.unit} >/dev/null 2>&1 || true

umask 077
mkdir -p /var/lib/flui
echo '${b64}' | base64 -d > /var/lib/flui/${p.unit}.bootstrap
cat > ${runner} <<'FLUI_RUNNER'
#!/bin/bash
rc=0
/bin/bash /var/lib/flui/${p.unit}.bootstrap || rc=$?
rm -f /var/lib/flui/${p.unit}.bootstrap
if [ "$rc" -eq 0 ]; then
  ${callback}
  echo "[Flui] FLUI_${p.role.toUpperCase()}_INSTALLED"
else
  echo "[Flui] ${BYOS_INSTALL_STOPPED} $rc."
fi
exit "$rc"
FLUI_RUNNER
chmod 700 ${runner}
touch ${BYOS_INSTALL_LOG}
chmod 600 ${BYOS_INSTALL_LOG}

if command -v systemd-run >/dev/null 2>&1; then
  systemd-run --unit=${p.unit} --collect \\
    --property=StandardOutput=append:${BYOS_INSTALL_LOG} \\
    --property=StandardError=append:${BYOS_INSTALL_LOG} \\
    ${runner} >/dev/null
else
  nohup ${runner} >>${BYOS_INSTALL_LOG} 2>&1 &
fi

echo "[Flui] Installing in the background. Flui follows it from here; to watch on this machine: tail -f ${BYOS_INSTALL_LOG}"
`;
}
