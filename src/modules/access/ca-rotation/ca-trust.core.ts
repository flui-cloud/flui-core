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

const OTHER_TRUST_FILE = `other=$(grep -E '^[[:space:]]*TrustedUserCAKeys[[:space:]]' "$cfg" | grep -v "$dst" || true)
if [ -n "$other" ]; then
  echo "[flui-ssh-ca] sshd trusts another file: $other"
  exit 1
fi`;

const SSHD_READS_TRUST = `if ! grep -qE "^[[:space:]]*TrustedUserCAKeys[[:space:]]+$dst" "$cfg"; then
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
${OTHER_TRUST_FILE}
install -m 0644 "$src" "$dst.flui-new"
mv -f "$dst.flui-new" "$dst"
${SSHD_READS_TRUST}`;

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

const REMOVE_FILE = 'remove_ca_keys';
const ADD_FILE = 'add_ca_keys';
const HANDOVER_SCRIPT_FILE = 'hand-over.sh';

/** Keys compared by type and body: a comment never decides whether a key is trusted. */
function keyLines(keys: string[]): string {
  return trustFile(
    keys.map((k) => k.trim().split(/\s+/).slice(0, 2).join(' ')),
  );
}

export function handoverVersion(remove: string[], add: string[]): string {
  const digest = createHash('sha256')
    .update(`${keyLines(remove)}--\n${keyLines(add)}`)
    .digest('hex');
  return `ho-${digest.slice(0, 12)}`;
}

/**
 * Takes the lost installation's CA out of the node's trusted file and puts the
 * new one in, leaving every other key the file holds where it is: a node may
 * trust keys Flui never wrote. Running it again changes nothing.
 */
export const CA_HANDOVER_SCRIPT = `#!/bin/sh
set -eu
dir="/run/system-upgrade/secrets/${CA_TRUST_SECRET}"
dst=/etc/ssh/${TRUST_FILE}
cfg=/etc/ssh/sshd_config
[ -s "$dir/${ADD_FILE}" ] || { echo "[flui-ssh-ca] no key to trust"; exit 1; }
${OTHER_TRUST_FILE}
touch "$dst"
awk 'FILENAME == ARGV[1] { drop[$1 " " $2] = 1; next } !(($1 " " $2) in drop)' "$dir/${REMOVE_FILE}" "$dst" > "$dst.flui-new"
while IFS= read -r key; do
  [ -n "$key" ] || continue
  awk -v k="$key" '($1 " " $2) == k { found = 1 } END { exit !found }' "$dst.flui-new" || echo "$key" >> "$dst.flui-new"
done < "$dir/${ADD_FILE}"
chmod 0644 "$dst.flui-new"
mv -f "$dst.flui-new" "$dst"
${SSHD_READS_TRUST}`;

/**
 * The same Plan as the rotation's, so it replaces whatever trust an earlier
 * rotation left there, and a node that was down catches up when it comes back.
 */
export function handoverManifest(remove: string[], add: string[]): string {
  const docs: HostPlanDoc[] = [
    hostPlanSecret(CA_TRUST_SECRET, {
      [REMOVE_FILE]: keyLines(remove),
      [ADD_FILE]: keyLines(add),
      [HANDOVER_SCRIPT_FILE]: CA_HANDOVER_SCRIPT,
    }),
    hostPlan(
      CA_TRUST_PLAN,
      { 'flui.cloud/ssh-ca-trust': 'true' },
      {
        concurrency: 5,
        version: handoverVersion(remove, add),
        nodeSelector: LINUX_NODES,
        tolerations: ALL_TAINTS,
        secrets: hostSecretMount(CA_TRUST_SECRET),
        upgrade: hostRun(CA_TRUST_SECRET, HANDOVER_SCRIPT_FILE),
      },
    ),
  ];
  return docs.map((d) => yaml.dump(d, { lineWidth: -1 })).join('---\n');
}

export function sshHandoverScript(remove: string[], add: string[]): string {
  return [
    'set -eu',
    'mkdir -p /run/flui-ssh-ca',
    `cat > /run/flui-ssh-ca/${REMOVE_FILE} <<'FLUI_KEYS'`,
    keyLines(remove).trimEnd(),
    'FLUI_KEYS',
    `cat > /run/flui-ssh-ca/${ADD_FILE} <<'FLUI_KEYS'`,
    keyLines(add).trimEnd(),
    'FLUI_KEYS',
    CA_HANDOVER_SCRIPT.replace(
      `/run/system-upgrade/secrets/${CA_TRUST_SECRET}`,
      '/run/flui-ssh-ca',
    ),
  ].join('\n');
}
