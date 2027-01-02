import {
  FLUI_SHARED_STORAGE_PATH,
  FluiStorageClass,
} from '../infrastructure/clusters/constants/storage-conventions';
import { MANIFEST_DIR } from '../platform-updates/services/manifest-master.read';
import { LOCK_DIR } from '../platform-updates/services/manifest-master.scripts';

export const DATABASES_NAMESPACE = 'flui-system';
/** Where the script says how the move goes: the API cannot, its databases are off. */
export const MOVE_RECORD = 'flui-databases-move';
export const SHARED_CLASS = 'local-path';
export const LOCAL_CLASS: string = FluiStorageClass.LOCAL;

const HOME = '/var/lib/flui/databases-move';
const UNIT = 'flui-databases-move.service';

/** The application, what K3s calls it, its claim and the file both come from. */
export const DATABASES = [
  ['postgres', 'statefulset', 'postgres-data', '02-postgres.yaml'],
  ['redis', 'deployment', 'redis-data', '03-redis.yaml'],
] as const;

const PLACES = `HOME_DIR=\${FLUI_MOVE_HOME:-${HOME}}
MANIFESTS=\${FLUI_MOVE_MANIFESTS:-${MANIFEST_DIR}}
LOCK=\${FLUI_MOVE_LOCK:-${LOCK_DIR}}
SHARED=\${FLUI_MOVE_SHARED:-${FLUI_SHARED_STORAGE_PATH}}
LOCAL=\${FLUI_MOVE_LOCAL:-/var/lib/flui/local}
UNITS=\${FLUI_MOVE_UNITS:-/etc/systemd/system}
NS=${DATABASES_NAMESPACE}
PATH=$PATH:/usr/local/bin
k() { k3s kubectl --request-timeout=20s "$@"; }
`;

/**
 * Runs as a service of the server, because the API is off while its own
 * databases move. `step` says how far it got: a server that restarts half way
 * runs this again and everything goes back.
 *
 * A claim made while no volume is reserved for it gets a new empty one, and a
 * database starting on it would look like a new installation. So K3s is told
 * to skip the two files until the end, every claim is made here with the name
 * of its volume, and nothing starts before the claim holds the right one.
 *
 * A claim on its way out still reads as bound, and takes the files of a volume
 * marked Delete with it. So going back keeps both the original and the copy
 * until PostgreSQL has said its data is there.
 */
export const MOVE_SCRIPT = `#!/bin/sh
set -u
umask 077
${PLACES}
log() { echo "$(date -u +%FT%TZ) $*" >> "$HOME_DIR/log"; }
tell() {
  log "$1: $2"
  k create configmap ${MOVE_RECORD} -n "$NS" --dry-run=client -o yaml \\
    --from-literal=state="$1" --from-literal=says="$2" \\
    --from-literal=startedAt="$(cat "$HOME_DIR/started")" \\
    --from-literal=changedAt="$(date -u +%FT%TZ)" \\
    | k apply -f - >> "$HOME_DIR/log" 2>&1
}
step() { echo "$1" > "$HOME_DIR/step.part" && mv "$HOME_DIR/step.part" "$HOME_DIR/step"; sync; }
note() { echo "$2" > "$HOME_DIR/$1"; }
noted() { cat "$HOME_DIR/$1" 2>/dev/null; }
tries() {
  left=$1; shift
  while ! "$@"; do left=$((left - 1)); [ "$left" -gt 0 ] || return 1; sleep 2; done
}

no_pods() { left_pods=$(k get pods -n "$NS" -l "app=$1" -o name 2>/dev/null) && [ -z "$left_pods" ]; }
stopped() { k scale "$2/$1" -n "$NS" --replicas=0 >/dev/null 2>&1 && tries 90 no_pods "$1"; }
started() { k scale "$2/$1" -n "$NS" --replicas=1 >/dev/null 2>&1; }
volume_of() { k get pvc "$1" -n "$NS" -o jsonpath='{.spec.volumeName}' 2>/dev/null; }
holds() { [ "$(k get pvc "$1" -n "$NS" -o jsonpath='{.metadata.deletionTimestamp}|{.status.phase} {.spec.volumeName}' 2>/dev/null)" = "|Bound $2" ]; }
kept() {
  k patch pv "$1" -p '{"spec":{"persistentVolumeReclaimPolicy":"Retain"}}' >/dev/null 2>&1 \\
    && [ "$(k get pv "$1" -o jsonpath='{.spec.persistentVolumeReclaimPolicy}' 2>/dev/null)" = Retain ]
}
path_of() { k get pv "$1" -o jsonpath='{.spec.hostPath.path}{.spec.local.path}' 2>/dev/null; }
postgres_says() {
  k exec -n "$NS" postgres-0 -- psql -U fluicloud -d fluicloud -Atc \\
    "select system_identifier, (select count(*) from pg_class), (select count(*) from migrations) from pg_control_system()" 2>/dev/null
}
postgres_answers() { postgres_says >/dev/null; }
redis_answers() {
  [ "$(k exec -n "$NS" deploy/redis -- sh -c 'REDISCLI_AUTH="$REDIS_PASSWORD" redis-cli ping' 2>/dev/null)" = PONG ]
}
claim_from() {
  awk -v RS='---\\n' '/kind: PersistentVolumeClaim/' "$MANIFESTS/$1" \\
    | sed "s/^  storageClassName: .*/  storageClassName: $2\\n  volumeName: $3/"
}
claim_gone() { k delete pvc "$1" -n "$NS" --ignore-not-found --timeout=60s --request-timeout=0 >> "$HOME_DIR/log" 2>&1; }
claim_on() {
  claim_gone "$1" && claim_from "$2" "$3" "$4" | k create -f - >> "$HOME_DIR/log" 2>&1 && tries 30 holds "$1" "$4"
}
reserve() {
  k patch pv "$2" --type=json -p "[{\\"op\\":\\"replace\\",\\"path\\":\\"/spec/claimRef\\",\\"value\\":{\\"apiVersion\\":\\"v1\\",\\"kind\\":\\"PersistentVolumeClaim\\",\\"namespace\\":\\"$NS\\",\\"name\\":\\"$1\\"}}]" >> "$HOME_DIR/log" 2>&1
}
new_volume() {
  k create -f - >> "$HOME_DIR/log" 2>&1 <<EOF
apiVersion: v1
kind: PersistentVolume
metadata:
  name: $2
  labels:
    flui.cloud/managed: "true"
    flui.cloud/scope: "system"
    flui.cloud/owner-kind: "platform"
    flui.cloud/owner-id: "flui-core"
spec:
  storageClassName: ${LOCAL_CLASS}
  persistentVolumeReclaimPolicy: Retain
  accessModes: [ReadWriteOnce]
  capacity:
    storage: $(k get pv "$(noted "$1.old")" -o jsonpath='{.spec.capacity.storage}')
  claimRef:
    apiVersion: v1
    kind: PersistentVolumeClaim
    namespace: $NS
    name: $1
  hostPath:
    path: $(noted "$1.path")
    type: Directory
  nodeAffinity:
    required:
      nodeSelectorTerms:
        - matchExpressions:
            - key: kubernetes.io/hostname
              operator: In
              values: [$(noted server)]
EOF
}
each() {
  while read -r app kind claim file <&3; do "$@" "$app" "$kind" "$claim" "$file" || return 1; done 3< "$HOME_DIR/databases"
}

start_flui() {
  copies=$(noted copies)
  k scale deployment/flui-api -n "$NS" --replicas="\${copies:-1}" >/dev/null 2>&1
  k rollout status deployment/flui-api -n "$NS" --timeout=300s --request-timeout=0 >> "$HOME_DIR/log" 2>&1
}
wait_for_disk() {
  mountpoint -q "$LOCAL" 2>/dev/null || return 0
  mkdir -p "$UNITS/k3s.service.d" \\
    && printf '[Unit]\\nRequiresMountsFor=%s\\n' "$LOCAL" > "$UNITS/k3s.service.d/20-flui-local.conf" \\
    && systemctl daemon-reload
}
close() {
  if [ -e "$HOME_DIR/locked" ]; then
    each unskip
    rmdir "$LOCK" 2>/dev/null
    rm -f "$HOME_DIR/locked"
  fi
  systemctl disable ${UNIT} >/dev/null 2>&1
  rm -f "$UNITS/${UNIT}"
  systemctl daemon-reload >/dev/null 2>&1
  rm -f "$HOME_DIR/step"
  exit 0
}
unskip() { rm -f "$MANIFESTS/$4.skip"; }

refuse() { tell refused "$1"; close; }
home() { holds "$3" "$(noted "$3.old")"; }
old_again() {
  old=$(noted "$3.old")
  [ -n "$old" ] || return 1
  holds "$3" "$old" && return 0
  kept "$old" && claim_gone "$3" && reserve "$3" "$old" && claim_on "$3" "$4" ${SHARED_CLASS} "$old"
}
drop_copy() {
  home "$@" || return 1
  policy=$(noted "$3.policy")
  k patch pv "$(noted "$3.old")" -p "{\\"spec\\":{\\"persistentVolumeReclaimPolicy\\":\\"\${policy:-Retain}\\"}}" >/dev/null 2>&1
  new=$(noted "$3.new"); made=$(noted "$3.path")
  if [ -n "$new" ]; then
    k delete pv "$new" --ignore-not-found --wait=false >/dev/null 2>&1
    case "$made" in "$LOCAL"/pvc-*) rm -rf "$made" ;; esac
  fi
  rm -f "$HOME_DIR/$3.new" "$HOME_DIR/$3.path"
}
same_as_before() { [ -z "$(noted identity)" ] || [ "$(postgres_says)" = "$(noted identity)" ]; }
back() {
  step back
  note why "$1"
  tell moving "Putting everything back as it was: $1."
  if { each home || { each stopped && each old_again; }; } && each started \\
    && tries 300 postgres_answers && tries 90 redis_answers \\
    && same_as_before && each drop_copy; then
    start_flui
    tell back "Nothing changed: $1. Flui runs on the same disk as before."
    close
  fi
  tell stuck "$1, and the databases could not be put back yet: the server tries again every minute. Their data is untouched on the shared volume. What happened is in $HOME_DIR/log on the server."
  exit 1
}

look() {
  volume=$(volume_of "$3")
  [ -n "$volume" ] || { echo "$3 has no volume" > "$HOME_DIR/why"; return 1; }
  case "$(path_of "$volume")" in
    "$SHARED"/*) ;;
    *) echo "the databases are not on the shared volume" > "$HOME_DIR/why"; return 1 ;;
  esac
  grep -q '^  storageClassName: ${SHARED_CLASS}$' "$MANIFESTS/$4" 2>/dev/null \\
    || { echo "$4 on the server is not the one Flui wrote" > "$HOME_DIR/why"; return 1; }
  note "$3.old" "$volume"
  note "$3.from" "$(path_of "$volume")"
  note "$3.policy" "$(k get pv "$volume" -o jsonpath='{.spec.persistentVolumeReclaimPolicy}')"
}
skip() { : > "$MANIFESTS/$4.skip"; }
room() {
  used=0
  for from in "$HOME_DIR"/*.from; do used=$((used + $(du -sk "$(cat "$from")" | cut -f1))); done
  need=$((used + used / 4 + 1048576))
  for place in "$LOCAL" /; do
    [ "$(df -Pk "$place" | awk 'NR==2 {print $4}')" -ge "$need" ] || return 1
  done
}
copy() {
  from=$(noted "$3.from")
  [ -d "$from" ] && [ ! -e "$from/pgdata/postmaster.pid" ] || return 1
  id=$(cat /proc/sys/kernel/random/uuid)
  note "$3.new" "pvc-$id"
  note "$3.path" "$LOCAL/pvc-\${id}_\${NS}_$3"
  cp -a "$from" "$(noted "$3.path")" 2>> "$HOME_DIR/log" && sync && diff -r "$from" "$(noted "$3.path")" >> "$HOME_DIR/log" 2>&1
}
same_files() { no_pods "$1" && [ ! -e "$(noted "$3.from")/pgdata/postmaster.pid" ]; }
switch() {
  new_volume "$3" "$(noted "$3.new")" || return 1
  kept "$(noted "$3.old")" || return 1
  claim_on "$3" "$4" ${LOCAL_CLASS} "$(noted "$3.new")"
}
write() {
  grep -q '^  storageClassName: ${LOCAL_CLASS}$' "$MANIFESTS/$4" && return 0
  cp -p "$MANIFESTS/$4" "$HOME_DIR/$4.before" \\
    && sed 's/^  storageClassName: ${SHARED_CLASS}$/  storageClassName: ${LOCAL_CLASS}/' "$HOME_DIR/$4.before" > "$HOME_DIR/$4" \\
    && chmod 600 "$HOME_DIR/$4" && cp "$HOME_DIR/$4" "$MANIFESTS/.$4.part" && mv "$MANIFESTS/.$4.part" "$MANIFESTS/$4" && sync
}
finish() {
  wait_for_disk
  each write || { tell stuck "The databases run on the disk of the server, and the files on the server could not be written. What happened is in $HOME_DIR/log."; exit 1; }
  if start_flui; then
    tell moved "The databases are on the disk of the server."
  else
    tell moved "The databases are on the disk of the server. Flui took longer than expected to start again."
  fi
  close
}

api_up() { k get --raw /readyz >/dev/null 2>&1; }
tries 300 api_up || exit 1
case "$(noted step)" in
  '') ;;
  moved) finish ;;
  back) back "$(noted why)" ;;
  *) back "the server restarted half way" ;;
esac

rm -f "$HOME_DIR"/*.old "$HOME_DIR"/*.new "$HOME_DIR"/*.path "$HOME_DIR"/*.from "$HOME_DIR"/*.policy "$HOME_DIR"/identity "$HOME_DIR"/copies "$HOME_DIR"/why
tell checking "Checking the server."
set -- $(k get nodes -l node-role.kubernetes.io/control-plane -o jsonpath='{.items[*].metadata.name}')
[ $# -eq 1 ] || refuse "Flui runs on more than one server, and the databases can only move on one"
note server "$1"
k get storageclass ${LOCAL_CLASS} >/dev/null 2>&1 || refuse "this server has no space of its own set up yet: update Flui first"
case "$(findmnt -n -o SOURCE -T "$LOCAL")" in
  /dev/loop*|"$(findmnt -n -o SOURCE /)") ;;
  *) refuse "the space set aside for databases is not on the disk of the server" ;;
esac
each look || refuse "$(noted why)"
room || refuse "there is not enough free space on the disk of the server"
mkdir "$LOCK" 2>/dev/null || refuse "another change to Flui is under way"
note locked yes
note copies "$(k get deployment flui-api -n "$NS" -o jsonpath='{.spec.replicas}')"

step stopping
tell moving "Flui is off while its databases move."
each skip || back "the disk of the server cannot be written"
stopped flui-api deployment || back "Flui did not stop in time"
tries 30 postgres_answers || back "PostgreSQL did not answer"
note identity "$(postgres_says)"
each stopped || back "the databases did not stop in time"
step copying
each copy || back "the copy was not identical"
each same_files || back "a database started again during the copy"
step switching
each switch || back "the new volumes were not accepted"
each started
tries 90 postgres_answers || back "PostgreSQL did not start on the new disk"
tries 90 redis_answers || back "Redis did not start on the new disk"
[ "$(postgres_says)" = "$(noted identity)" ] || back "PostgreSQL did not find the same data"
step moved
finish
`;

const unitFile = (home: string): string => `[Unit]
Description=Moves the databases of Flui to the disk of the server
After=k3s.service

[Service]
Type=oneshot
ExecStart=/bin/sh ${home}/move.sh
TimeoutStartSec=infinity
Restart=on-failure
RestartSec=60

[Install]
WantedBy=multi-user.target
`;

/** STARTED, or BUSY when a move is already under way. */
export function startScript(at: Date, move: string = MOVE_SCRIPT): string {
  const packed = Buffer.from(move, 'utf8').toString('base64');
  const list = DATABASES.map((one) => one.join(' ')).join('\n');
  return `set -eu
umask 077
${PLACES}
if [ -e "$HOME_DIR/step" ]; then echo BUSY; exit 0; fi
case "$(systemctl is-active ${UNIT} 2>/dev/null)" in active|activating) echo BUSY; exit 0 ;; esac
mkdir -p "$HOME_DIR"
echo '${packed}' | base64 -d > "$HOME_DIR/move.sh"
cat > "$HOME_DIR/databases" <<'FLUI_LIST'
${list}
FLUI_LIST
echo '${at.toISOString()}' > "$HOME_DIR/started"
cat > "$UNITS/${UNIT}" <<FLUI_UNIT
${unitFile('$HOME_DIR')}FLUI_UNIT
systemctl daemon-reload
systemctl enable ${UNIT} >/dev/null 2>&1
systemctl start --no-block ${UNIT}
echo STARTED
`;
}

/**
 * Gives the earlier copies back to the provisioner that made them, which
 * deletes their files. Only volumes nothing uses, and only on the shared one.
 */
export function dropScript(volumes: string[]): string {
  const unsafe = volumes.find((one) => !/^pvc-[0-9a-f-]{36}$/.test(one));
  if (unsafe) throw new Error(`Refusing to delete ${unsafe}`);
  return `set -u
${PLACES}
for one in ${volumes.join(' ')}; do
  is=$(k get pv "$one" -o jsonpath='{.status.phase} {.spec.hostPath.path}{.spec.local.path}' 2>/dev/null)
  case "$is" in
    "Released $SHARED"/*_"$NS"_*)
      k patch pv "$one" -p '{"spec":{"persistentVolumeReclaimPolicy":"Delete"}}' >/dev/null && echo "DROPPED $one" ;;
    '') echo "DROPPED $one" ;;
    *) echo "KEPT $one" ;;
  esac
done
`;
}
