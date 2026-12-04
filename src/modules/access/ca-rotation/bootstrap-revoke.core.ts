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

export const BOOTSTRAP_REVOKE_PLAN = 'flui-ssh-bootstrap-revoke';
export const BOOTSTRAP_REVOKE_SECRET = 'flui-ssh-bootstrap-revoke';
export const BOOTSTRAP_KEY_COMMENT = 'flui-bootstrap-';
export const BOOTSTRAP_REVOKE_MARKER = '[flui-ssh-bootstrap]';
const KEYS_FILE = 'bootstrap_keys';
const SCRIPT_FILE = 'revoke.sh';

/** The key material of each OpenSSH public key, once each, sorted. */
export function keyBlobs(publicKeys: string[]): string[] {
  const blobs = publicKeys
    .map((key) => key.trim().split(/\s+/)[1])
    .filter((blob): blob is string => !!blob);
  return [...new Set(blobs)].sort((a, b) => a.localeCompare(b));
}

/**
 * Takes every bootstrap key off the node's `authorized_keys`, root's and every
 * home's: the ones Flui names, by their material, and any whose comment says it
 * is one, which also covers the keys the CLI made for a control cluster.
 *
 * Nothing is removed from a node that does not trust Flui's CA, because there
 * the bootstrap key may be the only way in; that node fails the job instead,
 * and the Plan tries it again.
 */
export const BOOTSTRAP_REVOKE_SCRIPT = `#!/bin/sh
set -eu
keys="/run/system-upgrade/secrets/${BOOTSTRAP_REVOKE_SECRET}/${KEYS_FILE}"
pending=""
for f in /root/.ssh/authorized_keys /root/.ssh/authorized_keys2 /home/*/.ssh/authorized_keys /home/*/.ssh/authorized_keys2; do
  [ -f "$f" ] || continue
  awk -v keys="$keys" '
    BEGIN { while ((getline k < keys) > 0) if (k != "") drop[k] = 1 }
    {
      for (i = 1; i <= NF; i++)
        if (($i in drop) || index($i, "${BOOTSTRAP_KEY_COMMENT}") == 1) next
      print
    }' "$f" > "$f.flui-new"
  if cmp -s "$f" "$f.flui-new"; then rm -f "$f.flui-new"; else pending="$pending $f"; fi
done
if [ -z "$pending" ]; then
  echo "${BOOTSTRAP_REVOKE_MARKER} no bootstrap key on this node"
  exit 0
fi
ca=$(grep -hE '^[[:space:]]*TrustedUserCAKeys[[:space:]]' /etc/ssh/sshd_config /etc/ssh/sshd_config.d/*.conf 2>/dev/null | awk '{ print $2; exit }')
if [ -z "$ca" ] || [ "$ca" = none ] || [ ! -s "$ca" ]; then
  for f in $pending; do rm -f "$f.flui-new"; done
  echo "${BOOTSTRAP_REVOKE_MARKER} this node does not trust Flui's CA, its bootstrap key stays"
  exit 1
fi
removed=0
for f in $pending; do
  before=$(grep -c '' "$f" || true)
  after=$(grep -c '' "$f.flui-new" || true)
  cat "$f.flui-new" > "$f"
  rm -f "$f.flui-new"
  removed=$((removed + before - after))
done
echo "${BOOTSTRAP_REVOKE_MARKER} removed $removed bootstrap key(s)"
`;

function keysFile(publicKeys: string[]): string {
  const blobs = keyBlobs(publicKeys);
  return blobs.length ? `${blobs.join('\n')}\n` : '';
}

export function revokeVersion(publicKeys: string[]): string {
  const digest = createHash('sha256')
    .update(BOOTSTRAP_REVOKE_SCRIPT)
    .update(keysFile(publicKeys))
    .digest('hex');
  return `revoke-${digest.slice(0, 12)}`;
}

/**
 * The Plan that keeps bootstrap keys off every node of a cluster. It stays on
 * the cluster, so a node that joins later is cleaned as soon as it is part of
 * it, which is after the last moment its creation could have needed the key.
 */
export function revokeManifest(publicKeys: string[]): string {
  const docs: HostPlanDoc[] = [
    hostPlanSecret(BOOTSTRAP_REVOKE_SECRET, {
      [KEYS_FILE]: keysFile(publicKeys),
      [SCRIPT_FILE]: BOOTSTRAP_REVOKE_SCRIPT,
    }),
    hostPlan(
      BOOTSTRAP_REVOKE_PLAN,
      { 'flui.cloud/ssh-bootstrap-revoke': 'true' },
      {
        concurrency: 5,
        version: revokeVersion(publicKeys),
        nodeSelector: LINUX_NODES,
        tolerations: ALL_TAINTS,
        secrets: hostSecretMount(BOOTSTRAP_REVOKE_SECRET),
        upgrade: hostRun(BOOTSTRAP_REVOKE_SECRET, SCRIPT_FILE),
      },
    ),
  ];
  return docs.map((d) => yaml.dump(d, { lineWidth: -1 })).join('---\n');
}
