import { createHash } from 'node:crypto';
import * as yaml from 'js-yaml';
import {
  ALL_TAINTS,
  HostPlanDoc,
  LINUX_NODES,
  hostPlan,
  hostPlanSecret,
  hostRun,
  hostSecretMount,
} from '../../../common/k8s/host-plan.util';

export const CA_TRUST_PLAN = 'flui-ssh-ca-trust';
export const CA_TRUST_SECRET = 'flui-ssh-ca-trust';
const TRUST_FILE = 'trusted_user_ca_keys';
const SCRIPT_FILE = 'trust.sh';

/** Every certificate Flui signs lives at most this long; the terminal's is the longest. */
export const LONGEST_CERTIFICATE_SECONDS = 1800;

/** One key per line, trimmed, deduplicated, in the order given. */
export function trustFile(keys: string[]): string {
  const lines = [
    ...new Set(keys.flatMap((k) => k.split('\n')).map((k) => k.trim())),
  ].filter(Boolean);
  return lines.length ? `${lines.join('\n')}\n` : '';
}

export function trustVersion(keys: string[]): string {
  const digest = createHash('sha256').update(trustFile(keys)).digest('hex');
  return `ca-${digest.slice(0, 12)}`;
}

/**
 * Replaces the node's trusted CA file in one move and makes sure sshd reads it.
 * sshd reads the file at every authentication, so changing its contents needs
 * no reload; only adding the `TrustedUserCAKeys` line does, after `sshd -t`
 * accepts the result. A node that names another file is refused rather than
 * silently left on its old trust.
 */
export const CA_TRUST_SCRIPT = `#!/bin/sh
set -eu
src="/run/system-upgrade/secrets/${CA_TRUST_SECRET}/${TRUST_FILE}"
dst=/etc/ssh/${TRUST_FILE}
cfg=/etc/ssh/sshd_config
[ -s "$src" ] || { echo "[flui-ssh-ca] no key to trust"; exit 1; }
other=$(grep -E '^[[:space:]]*TrustedUserCAKeys[[:space:]]' "$cfg" | grep -v "$dst" || true)
if [ -n "$other" ]; then
  echo "[flui-ssh-ca] sshd trusts another file: $other"
  exit 1
fi
install -m 0644 "$src" "$dst.flui-new"
mv -f "$dst.flui-new" "$dst"
if ! grep -qE "^[[:space:]]*TrustedUserCAKeys[[:space:]]+$dst" "$cfg"; then
  cp "$cfg" "$cfg.flui-bak"
  echo "TrustedUserCAKeys $dst" >> "$cfg"
  if command -v sshd >/dev/null 2>&1 && ! sshd -t; then
    mv -f "$cfg.flui-bak" "$cfg"
    echo "[flui-ssh-ca] sshd refused the configuration, left as it was"
    exit 1
  fi
  rm -f "$cfg.flui-bak"
  systemctl reload ssh 2>/dev/null || systemctl reload sshd 2>/dev/null || true
fi
echo "[flui-ssh-ca] trusting $(grep -c . "$dst") key(s)"
`;

/**
 * The Plan that keeps every node's trusted CA file equal to `keys`. It stays on
 * the cluster after the rotation, so a node that was down catches up when it
 * comes back.
 */
export function trustManifest(keys: string[]): string {
  const docs: HostPlanDoc[] = [
    hostPlanSecret(CA_TRUST_SECRET, {
      [TRUST_FILE]: trustFile(keys),
      [SCRIPT_FILE]: CA_TRUST_SCRIPT,
    }),
    hostPlan(
      CA_TRUST_PLAN,
      { 'flui.cloud/ssh-ca-trust': 'true' },
      {
        concurrency: 5,
        version: trustVersion(keys),
        nodeSelector: LINUX_NODES,
        tolerations: ALL_TAINTS,
        secrets: hostSecretMount(CA_TRUST_SECRET),
        upgrade: hostRun(CA_TRUST_SECRET, SCRIPT_FILE),
      },
    ),
  ];
  return docs.map((d) => yaml.dump(d, { lineWidth: -1 })).join('---\n');
}

export interface TrustJobView {
  node: string;
  version: string | null;
  succeeded: boolean;
  failed: boolean;
}

export interface TrustProgress {
  done: string[];
  pending: string[];
  failed: string[];
}

/**
 * Where each node stands on `version`, from the Plan's jobs and what was already
 * seen done: the controller removes finished jobs after a while, so a node once
 * seen done stays done.
 */
export function trustProgress(
  nodes: string[],
  jobs: TrustJobView[],
  version: string,
  seenDone: string[] = [],
): TrustProgress {
  const progress: TrustProgress = { done: [], pending: [], failed: [] };
  for (const node of [...nodes].sort((a, b) => a.localeCompare(b))) {
    const mine = jobs.filter((j) => j.node === node && j.version === version);
    if (seenDone.includes(node) || mine.some((j) => j.succeeded)) {
      progress.done.push(node);
    } else if (mine.some((j) => j.failed)) {
      progress.failed.push(node);
    } else {
      progress.pending.push(node);
    }
  }
  return progress;
}

export const SSH_TRUST_MARKER = '[flui-ssh-ca] trusting';

/** The same change for a node reached over SSH, with the keys written inline. */
export function sshTrustScript(keys: string[]): string {
  return [
    'set -eu',
    'mkdir -p /run/flui-ssh-ca',
    `cat > /run/flui-ssh-ca/${TRUST_FILE} <<'FLUI_KEYS'`,
    trustFile(keys).trimEnd(),
    'FLUI_KEYS',
    CA_TRUST_SCRIPT.replace(
      `/run/system-upgrade/secrets/${CA_TRUST_SECRET}`,
      '/run/flui-ssh-ca',
    ),
  ].join('\n');
}
