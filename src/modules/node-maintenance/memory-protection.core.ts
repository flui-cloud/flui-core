import type * as k8s from '@kubernetes/client-node';
import { parseStorageQuantityToBytes } from '../../common/utils/storage-quantity.util';

export type K3sRole = 'server' | 'agent';

export interface MemoryRecipe {
  systemReservedMi: number;
  kubeReservedMi: number;
  evictionHardMi: number;
  evictionSoftMi: number;
}

export const MEMORY_PROTECTION_FILE =
  '/etc/rancher/k3s/config.yaml.d/50-flui-memory.yaml';
export const MEMORY_PROTECTION_LABEL = 'flui.cloud/memory-protection';
export const POD_MAX_PIDS = 4096;
/**
 * Threads kept out of the pods' reach. Without them the kubelet lets the pods
 * together take every thread the kernel allows, and a few pods that fork
 * without end leave K3s, containerd and SSH unable to start one. There is no
 * eviction on free threads on purpose: tried on K3s, the kubelet evicted other
 * pods, the platform's among them, before the one that forked.
 */
export const SYSTEM_RESERVED_PIDS = 2048;
export const KUBE_RESERVED_PIDS = 4096;
/** Below this, memory is what a node runs out of first. */
export const SMALL_NODE_MI = 8192;
/**
 * How much K3s lets its memory grow before cleaning it, in percent, on a small
 * node. Go's own 100 costs 90 MiB more on 4 GiB for the same processor time; a
 * fixed ceiling saves as much only where it is low enough to keep K3s busy
 * cleaning when it grows.
 */
export const K3S_GOGC = 50;
export const EVICTION_HARD_MI = 200;
export const EVICTION_SOFT_MI = 300;

const MI = 1024 * 1024;

const roundUp = (mi: number) => Math.floor((mi + 63) / 64) * 64;
const clamp = (value: number, low: number, high: number) =>
  Math.min(high, Math.max(low, value));

/**
 * What a node keeps for itself, from its memory alone so the node can work it
 * out the same way. A 12 GiB node with 110 pods needs 768Mi for the system,
 * 2Gi for K3s; with less, K3s exits when the pods use their limits. Smaller
 * nodes scale down from there, and an agent runs without the API server and
 * etcd. What is kept is more than they use, and has to be: on 4 GiB, with
 * 1152Mi kept instead of 1536Mi and every application growing at once, 22 MiB
 * were left free and the API server was silent for a minute. Pods are evicted
 * at the same free memory on every node: in proportion it would be 640Mi on
 * 4 GiB, which the platform alone leaves free with little to spare.
 */
export function memoryRecipe(role: K3sRole, totalMi: number): MemoryRecipe {
  const server = clamp(
    roundUp(1024 + Math.trunc((totalMi - 4096) / 8)),
    1024,
    2048,
  );
  return {
    systemReservedMi: totalMi < SMALL_NODE_MI ? 512 : 768,
    kubeReservedMi:
      role === 'server'
        ? server
        : clamp(roundUp(Math.trunc(server / 2)), 512, 1024),
    evictionHardMi: EVICTION_HARD_MI,
    evictionSoftMi: EVICTION_SOFT_MI,
  };
}

/** What pods may still reserve once the recipe is in force. */
export function allocatableUnder(
  recipe: MemoryRecipe,
  totalMi: number,
): number {
  return (
    totalMi -
    recipe.systemReservedMi -
    recipe.kubeReservedMi -
    recipe.evictionHardMi
  );
}

export interface ProtectionCheck {
  fits: boolean;
  recipe: MemoryRecipe;
  requestedMi: number;
  allocatableMi: number;
}

/**
 * A kubelet that restarts with less to hand out admits the pods it finds
 * again, and refuses those that no longer fit. So the recipe goes on a node
 * only while what its pods already reserve still fits under it.
 */
export function protectionCheck(input: {
  role: K3sRole;
  capacityMemory: string | undefined;
  requestedBytes: number;
}): ProtectionCheck {
  const totalMi = Math.floor(
    parseStorageQuantityToBytes(input.capacityMemory) / MI,
  );
  const recipe = memoryRecipe(input.role, totalMi);
  const requestedMi = Math.ceil(input.requestedBytes / MI);
  const allocatableMi = allocatableUnder(recipe, totalMi);
  return {
    fits: totalMi > 0 && requestedMi <= allocatableMi,
    recipe,
    requestedMi,
    allocatableMi,
  };
}

const memoryOf = (containers: k8s.V1Container[] | undefined) =>
  (containers ?? []).map((c) =>
    parseStorageQuantityToBytes(c.resources?.requests?.memory),
  );

/**
 * What the pods on each node reserve, counted as the kubelet admits them: a
 * pod reserves its containers together, or its largest init container when
 * that is more. Finished pods reserve nothing.
 */
export function memoryRequestedByNode(pods: k8s.V1Pod[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const pod of pods) {
    const node = pod.spec?.nodeName;
    const phase = pod.status?.phase;
    if (!node || phase === 'Succeeded' || phase === 'Failed') continue;
    const running = memoryOf(pod.spec?.containers).reduce((a, b) => a + b, 0);
    const init = Math.max(0, ...memoryOf(pod.spec?.initContainers));
    out.set(node, (out.get(node) ?? 0) + Math.max(running, init));
  }
  return out;
}

/**
 * The same recipe in shell, for the node to apply from its own memory. Kept
 * without `${}` so it can sit in a TypeScript template; the spec runs it and
 * compares every value with `memoryRecipe`.
 */
export const MEMORY_RECIPE_SHELL = String.raw`flui_up() { echo $(( ($1 + 63) / 64 * 64 )); }
flui_clamp() {
  v=$1
  [ "$v" -lt "$2" ] && v=$2
  [ "$v" -gt "$3" ] && v=$3
  echo "$v"
}
flui_memory_recipe() {
  total=$(awk '/^MemTotal:/ {print int($2 / 1024)}' /proc/meminfo)
  [ -n "$2" ] && total=$2
  server=$(flui_clamp "$(flui_up $((1024 + (total - 4096) / 8)))" 1024 2048)
  if [ "$1" = server ]; then
    kube=$server
  else
    kube=$(flui_clamp "$(flui_up $((server / 2)))" 512 1024)
  fi
  hard=${EVICTION_HARD_MI}
  soft=${EVICTION_SOFT_MI}
  system=768
  [ "$total" -lt ${SMALL_NODE_MI} ] && system=512
  return 0
}
flui_memory_config() {
  flui_memory_recipe "$1" "$2"
  echo '# Written by Flui: memory and threads kept for the system and K3s, and where pods start to be evicted.'
  echo 'kubelet-arg+:'
  printf '  - "system-reserved=memory=%sMi,pid=${SYSTEM_RESERVED_PIDS}"\n' "$system"
  printf '  - "kube-reserved=memory=%sMi,pid=${KUBE_RESERVED_PIDS}"\n' "$kube"
  printf '  - "eviction-hard=memory.available<%sMi,nodefs.available<5%%,imagefs.available<5%%"\n' "$hard"
  printf '  - "eviction-soft=memory.available<%sMi"\n' "$soft"
  echo '  - "eviction-soft-grace-period=memory.available=10s"'
  echo '  - "eviction-max-pod-grace-period=30"'
  echo '  - "pod-max-pids=${POD_MAX_PIDS}"'
}
# How often K3s cleans its memory. Read by K3s when it next starts.
flui_k3s_cleaning() {
  flui_memory_recipe server "$2"
  units=/etc/systemd/system
  [ "$#" -gt 2 ] && units=$3
  cleaning=$units/$1.service.d/30-flui-memory.conf
  if [ "$total" -lt ${SMALL_NODE_MI} ]; then
    mkdir -p "$units/$1.service.d"
    printf '[Service]\nEnvironment=GOGC=${K3S_GOGC}\n' > "$cleaning"
  else
    rm -f "$cleaning"
  fi
}
`;

/**
 * Writes the recipe where K3s reads it at start and protects K3s's own memory
 * now. The file changes only when its content does, so the node status can
 * tell a K3s that still runs without it, and the maintenance window restarts
 * K3s to apply it.
 */
export function memoryProtectionScript(): string {
  return `#!/bin/sh
set -u
log() { echo "[flui-memory-protection] $*"; }
${MEMORY_RECIPE_SHELL}
role=server
unit=k3s
if [ ! -f /etc/systemd/system/k3s.service ] && [ -f /etc/systemd/system/k3s-agent.service ]; then
  role=agent
  unit=k3s-agent
fi
conf=${MEMORY_PROTECTION_FILE}
mkdir -p "$(dirname "$conf")"
flui_memory_config "$role" "" > "$conf.flui"
if cmp -s "$conf.flui" "$conf"; then
  rm -f "$conf.flui"
else
  mv "$conf.flui" "$conf"
  log "memory protection written; K3s applies it when it next starts, in the maintenance window"
fi
flui_k3s_cleaning "$unit" "" && systemctl daemon-reload >/dev/null 2>&1
flui_memory_recipe "$role" ""
systemctl set-property "$unit.service" MemoryLow="$kube"M >/dev/null 2>&1 || log "could not protect the memory of $unit"
systemctl set-property system.slice MemoryLow=$((kube + 512))M >/dev/null 2>&1 || log "could not protect the memory of the system services"
log "$unit keeps $kube MiB, the system $system MiB; pods are evicted below $hard MiB free"
exit 0
`;
}

/**
 * Whether K3s still runs without the recipe written on its node: K3s reads its
 * configuration only when it starts.
 */
export const K3S_RESTART_CHECK_SHELL = `conf=${MEMORY_PROTECTION_FILE}
unit=k3s
[ -f /etc/systemd/system/k3s.service ] || unit=k3s-agent
k3s_restart=0
memory_protection=0
if [ -f "$conf" ]; then
  memory_protection=1
  started=$(date -d "$(systemctl show "$unit" -p ExecMainStartTimestamp --value)" +%s 2>/dev/null || echo 0)
  [ "$(stat -c %Y "$conf")" -gt "$started" ] && k3s_restart=1
fi
`;
