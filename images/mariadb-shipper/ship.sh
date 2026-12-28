#!/bin/bash
#
# Ships a MariaDB's binary logs to object storage, continuously.
#
# Postgres hands each finished WAL segment to a command of Flui's choosing, so
# shipping is the database's own job. MariaDB writes its binary logs and forgets
# about them — nothing calls out — so something has to be alive and reading.
# That is this. It runs beside the database in the same pod, which is why
# kubelet restarts it, counts the restarts and keeps its logs.
#
# It never holds a credential Flui gave it: the MariaDB password comes from the
# pod's own environment, the same environment the database itself uses. Flui
# supplies object-storage credentials and nothing else.
#
# The rule the whole script is built around: **never purge a binary log that
# object storage has not confirmed.** A stalled shipper must fill a disk, which
# somebody notices, rather than quietly eat the recovery window, which nobody
# notices until a restore.

set -uo pipefail

HOST="${FLUI_DB_HOST:-127.0.0.1}"
PORT="${FLUI_DB_PORT:-3306}"
SPOOL="${FLUI_SPOOL_DIR:-/var/spool/flui-binlog}"
TICK="${FLUI_TICK_SECONDS:-60}"

# Where the destination arrives, and why it is a file rather than environment.
#
# This container is present on every MariaDB the catalog installs, whether or
# not anyone has asked for backups — that is what makes enabling one a change
# of configuration instead of a restart of the database. But a destination only
# exists once a policy does, and environment variables are fixed for the life
# of a pod: reading the destination from the environment would have put the
# restart back, in the one place the design exists to avoid it.
#
# A Secret mounted as a file updates in place, so creating the policy makes
# this appear and deleting it makes it vanish, both without touching the
# database. Until it appears this loop stays idle and says so.
CONFIG="${FLUI_CONFIG_FILE:-/etc/flui/shipper/config}"

mkdir -p "$SPOOL"
cd "$SPOOL" || exit 1

log() { printf '%s [shipper] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }

# This container must never exit on its own.
#
# It is an ordinary container in the database's pod, so kubelet counts its
# exits and a CrashLoopBackOff makes the whole pod not-Ready — which takes the
# database out of its Service and off the network for everything that connects
# to it. A backup companion that can take the database down has inverted its
# own purpose, so every condition it cannot work under is an idle state that
# says so, not an exit.
DBPW="${MARIADB_ROOT_PASSWORD:-}"

# Re-read every tick rather than once at start: a policy can be created,
# changed or deleted while this runs, and none of those should need a restart.
load_config() {
  [ -r "$CONFIG" ] || return 1
  # Clear first: sourcing does not unset a key that has disappeared, so a
  # value removed from the Secret would otherwise keep its last reading
  # forever — including the destination this ships to.
  unset FLUI_S3_REMOTE FLUI_APP_ID FLUI_CONFIG_COMPLETE
  unset FLUI_ENCRYPTION FLUI_CRYPT_PASSWORD FLUI_CRYPT_PASSWORD2 FLUI_COMPRESSION
  unset RCLONE_CONFIG_FLUI_TYPE RCLONE_CONFIG_FLUI_PROVIDER \
        RCLONE_CONFIG_FLUI_ACCESS_KEY_ID RCLONE_CONFIG_FLUI_SECRET_ACCESS_KEY \
        RCLONE_CONFIG_FLUI_ENDPOINT RCLONE_CONFIG_FLUI_REGION \
        RCLONE_CONFIG_FLUI_FORCE_PATH_STYLE
  unset RCLONE_CONFIG_FLUI_CRYPT_TYPE RCLONE_CONFIG_FLUI_CRYPT_REMOTE \
        RCLONE_CONFIG_FLUI_CRYPT_FILENAME_ENCRYPTION \
        RCLONE_CONFIG_FLUI_CRYPT_DIRECTORY_NAME_ENCRYPTION \
        RCLONE_CONFIG_FLUI_CRYPT_PASSWORD RCLONE_CONFIG_FLUI_CRYPT_PASSWORD2
  # shellcheck disable=SC1090
  . "$CONFIG" 2>/dev/null || return 1
  # The sentinel is the last line the writer emits, so a file that is present
  # but incomplete is refused instead of half-applied. kubelet swaps the whole
  # directory atomically, so this should never fire — which is exactly why it
  # is cheap to keep and expensive to have assumed.
  [ "${FLUI_CONFIG_COMPLETE:-}" = "1" ] || return 1
  [ -n "${FLUI_S3_REMOTE:-}" ] && [ -n "${FLUI_APP_ID:-}" ] || return 1
  # An encrypted repository is the `flui_crypt` remote over the same bucket.
  # rclone takes only obscured passwords from its environment, so they are
  # obscured here, from stdin; failing to is an idle tick, never a plaintext
  # upload, because `flui_crypt:` does not exist until this succeeds.
  if [ -n "${FLUI_CRYPT_PASSWORD:-}" ]; then
    export RCLONE_CONFIG_FLUI_CRYPT_TYPE=crypt
    export RCLONE_CONFIG_FLUI_CRYPT_REMOTE=flui:
    export RCLONE_CONFIG_FLUI_CRYPT_FILENAME_ENCRYPTION=off
    export RCLONE_CONFIG_FLUI_CRYPT_DIRECTORY_NAME_ENCRYPTION=false
    RCLONE_CONFIG_FLUI_CRYPT_PASSWORD="$(printf '%s' "$FLUI_CRYPT_PASSWORD" | rclone obscure -)" || return 1
    RCLONE_CONFIG_FLUI_CRYPT_PASSWORD2="$(printf '%s' "${FLUI_CRYPT_PASSWORD2:-}" | rclone obscure -)" || return 1
    export RCLONE_CONFIG_FLUI_CRYPT_PASSWORD RCLONE_CONFIG_FLUI_CRYPT_PASSWORD2
  fi
  REMOTE="${FLUI_S3_REMOTE}/binlog"
  BASE_REMOTE="${FLUI_S3_REMOTE}/base"
  COMPRESS=""
  if [ "${FLUI_COMPRESSION:-}" = "zstd" ] && command -v zstd >/dev/null 2>&1; then
    COMPRESS=zstd
  fi
  return 0
}

# Every call to object storage, with a deadline.
#
# rclone's defaults retry for minutes, and each tick makes several calls: an
# unreachable endpoint stopped the loop dead — no upload, no purge, and no
# `report_lag` line either, so the one symptom of an outage was that the
# shipper went quiet. A backup companion that says nothing while it is failing
# is the thing this design exists to avoid, so the calls fail fast and the loop
# keeps ticking and keeps saying what it cannot do.
rc() {
  rclone --contimeout 10s --timeout 30s --retries 1 --low-level-retries 2 "$@"
}

mysql_cmd() {
  mariadb -h "$HOST" -P "$PORT" -uroot -p"$DBPW" -N -B -e "$1" 2>/dev/null
}

binlog_position() {
  mysql_cmd 'SHOW MASTER STATUS' | awk 'NR==1{print $1":"$2}'
}

flush_if_written() {
  local now
  now="$(binlog_position)"
  [ -n "$now" ] || return 0
  [ "$now" = "${FLUSHED_AT:-}" ] && return 0
  mysql_cmd 'FLUSH BINARY LOGS' >/dev/null
  FLUSHED_AT="$(binlog_position)"
}

# The oldest log any retained base still needs, read from the repository.
#
# From the repository and not from the config, because only the repository
# knows which bases survived — the same rule the recoverable window follows.
# A base records the log it ends at inside itself and, so this can be answered
# without pulling a multi-gigabyte stream, in a sibling `binlog_info` written
# in the same format.
base_start_file() {
  rc cat "$BASE_REMOTE/$1/binlog_info" 2>/dev/null \
    | awk -F'\t' 'NR==1{print $1}'
}

# Is every log from $1 to $2 in the repository?
#
# The gate on advancing the floor. Moving it means the server stops holding the
# logs below it, so from that moment the repository is the only place they
# exist — and if it has a hole there, the older bases it still holds can no
# longer be brought forward. The restore refuses on such a hole, which is the
# right end of the story; this keeps it from being written in the first place.
repo_contiguous() {
  [ -n "$REPO_LIST" ] || return 1
  printf '%s\n' "$REPO_LIST" | awk -F';' -v from="$1" -v to="$2" '
    function num(s) { sub(/\.zst$/, "", s); sub(/.*\./, "", s); return s + 0 }
    $2 ~ /^binlog\.[0-9]+(\.zst)?$/ { have[num($2)] = 1 }
    END { for (n = num(from); n < num(to); n++) if (!(n in have)) exit 1; exit 0 }'
}

# One listing of the repository's logs per step, as `size;name`. Through
# `flui_crypt` the size is the plaintext one, so it compares with the server's.
refresh_repo_list() {
  REPO_LIST="$(rc lsf --format sp "$REMOTE/" 2>/dev/null | grep -E ';binlog\.[0-9]+(\.zst)?$')"
}

# The server's own logs as `name size`, newest last. The last one is active.
refresh_server_logs() {
  SERVER_LOGS="$(mysql_cmd 'SHOW BINARY LOGS' | awk '{print $1" "$2}')"
}

repo_plain_size() {
  printf '%s\n' "$REPO_LIST" | awk -F';' -v n="$1" '$2==n{print $1}'
}

repo_has_zst() {
  printf '%s\n' "$REPO_LIST" | grep -x "[0-9]*;$1\.zst" >/dev/null
}

server_size() {
  printf '%s\n' "$SERVER_LOGS" | awk -v n="$1" '$1==n{print $2}'
}

server_active() {
  printf '%s\n' "$SERVER_LOGS" | tail -1 | awk '{print $1}'
}

# A closed log the repository holds whole: compressed (written only from a
# local copy the server's own size vouched for), or plain at the server's size.
complete_in_repo() {
  local f="$1" want have
  repo_has_zst "$f" && return 0
  want="$(server_size "$f")"
  have="$(repo_plain_size "$f")"
  [ -n "$want" ] && [ -n "$have" ] && [ "$want" = "$have" ]
}

# The first log the server still has to keep because the repository does not
# hold it whole; the active log when every closed one is.
first_incomplete_log() {
  local active name
  active="$(server_active)"
  [ -n "$active" ] || return 0
  for name in $(printf '%s\n' "$SERVER_LOGS" | awk '{print $1}'); do
    [ "$name" = "$active" ] && break
    complete_in_repo "$name" || { echo "$name"; return 0; }
  done
  echo "$active"
}

# The oldest log the server still has to keep.
#
# The NEWEST base's starting log, not the oldest. Reading the oldest meant the
# floor was the first base ever taken and never moved again — and with
# `binlog_expire_logs_seconds = 0` the server would retain every log since that
# first base for the life of the policy, which is the disk-fill this whole
# design exists to avoid, arriving slowly instead of at once. Everything below
# the new floor stays recoverable from the repository, which is why advancing
# is gated on the repository actually holding it.
# The starting log of the OLDEST base the repository still holds.
#
# "Holds" means it has a position file: a base whose stream has landed but
# whose `binlog_info` has not is invisible to every reader, including the
# restore, and must be invisible here too — otherwise a floor would be derived
# from a base nothing can use.
oldest_base_start() {
  local b f
  for b in $(rc lsf "$BASE_REMOTE/" 2>/dev/null | tr -d / | sort); do
    f="$(base_start_file "$b")"
    [ -n "$f" ] && { echo "$f"; return 0; }
  done
}

newest_base_start() {
  local b f last=""
  for b in $(rc lsf "$BASE_REMOTE/" 2>/dev/null | tr -d / | sort); do
    f="$(base_start_file "$b")"
    [ -n "$f" ] && last="$f"
  done
  echo "$last"
}

# What the SERVER still has to keep: the newest base's starting log when the
# repository provably holds everything between the two, otherwise the oldest's.
#
# Above both, once the repository holds every closed log whole up to the first
# one it does not: the server then keeps only what is not yet safe elsewhere,
# however long ago the newest base was taken.
purge_floor() {
  local oldest newest floor complete
  oldest="$(oldest_base_start)"
  [ -z "$oldest" ] && return 0
  newest="$(newest_base_start)"
  floor="$oldest"
  if [ -n "$newest" ] && [ "$newest" != "$oldest" ] \
     && repo_contiguous "$oldest" "$newest"; then
    floor="$newest"
  fi
  complete="$(first_incomplete_log)"
  if [ -n "$complete" ] && [ "$floor" \< "$complete" ] \
     && repo_contiguous "$oldest" "$complete"; then
    floor="$complete"
  fi
  echo "$floor"
}

# What the REPOSITORY no longer needs: everything below the oldest surviving
# base's starting log.
#
# A different floor from the server's, and necessarily lower. The server may
# forget everything up to the newest base because the repository still has the
# rest; the repository may only forget what no surviving base could ever be
# replayed forward from — and nothing surviving begins earlier than its oldest.
#
# Takes the floor as an argument rather than recomputing it, so that a base
# deleted by retention between one call and the next cannot make this prune
# reach above the floor the server was purged to in the same tick.
prune_repository() {
  local floor="$1" f
  [ -z "$floor" ] && return 0
  for f in $(printf '%s\n' "$REPO_LIST" | awk -F';' '{print $2}' | sort); do
    [ "${f%.zst}" \< "$floor" ] || break
    rc deletefile "$REMOTE/$f" >/dev/null 2>&1 \
      && log "removed $f from the repository: no surviving base backup starts that early"
  done
}

# `--stop-never` follows the server like a replica and writes each log verbatim.
# It exits when the connection drops — a database restart, a network blip — so
# the supervisor loop below brings it back rather than assuming it stays up.
READER_SAID="${TMPDIR:-/tmp}/flui-reader.err"

start_reader() {
  local first floor said
  said="$(flui-server-tls "$HOST" "$PORT" 2>&1)"
  first="$(mysql_cmd 'SHOW BINARY LOGS' | head -1 | awk '{print $1}')"
  [ -z "$first" ] && return 1

  # Start at the oldest log any retained base still needs, never below it.
  #
  # Measured, and the reason this is not an optimisation: starting at the
  # server's oldest log meant the first purge — which deletes everything below
  # that same floor — removed the file the reader was streaming at that
  # instant. The dump thread died on it and the reader carried on from the next
  # rotation, silently skipping `binlog.000002`: the one file the base's
  # recorded position points into, and therefore the only one whose absence
  # makes the base unrecoverable. Beginning at the floor makes the reader and
  # the purge agree by construction instead of by timing.
  refresh_repo_list
  refresh_server_logs
  floor="$(purge_floor)"
  if [ -n "$floor" ]; then
    if [ "$first" \< "$floor" ]; then
      first="$floor"
    elif [ "$floor" \< "$first" ]; then
      # The log a retained base needs is no longer on the server — someone
      # purged by hand, or the server's own expiry ran while no policy was
      # active. Nothing can close that hole from here, and saying so is the
      # only useful thing to do: the restore's own check is the last guard.
      log "WARNING: a base backup starts at $floor but the server's oldest log is $first — the window between them exists only in object storage, and a base older than $first can no longer be brought forward from this server"
    fi
  fi
  mariadb-binlog \
    --read-from-remote-server \
    --host="$HOST" --port="$PORT" \
    --user=root --password="$DBPW" \
    --raw --stop-never \
    --result-file="$SPOOL/" \
    "$first" 2> >(tee "$READER_SAID" >&2) &
  READER_PID=$!
  # Backgrounding always succeeds, so without this a reader that dies on its
  # first command — a starting log the server does not have — is reported as
  # started on every tick while nothing is ever shipped, and the only symptom
  # is `report_lag` describing the edge as merely behind.
  sleep 1
  if ! kill -0 "$READER_PID" 2>/dev/null; then
    READER_PID=""
    # Waiting does not fix this one, and calling it a database out of reach
    # hides that nothing will ever be shipped.
    if grep -q 'reported unrecognized' "$READER_SAID" 2>/dev/null; then
      log "ERROR: the mariadb-binlog in this image does not recognise the version of this server, so none of its binary logs can be shipped until the image is newer; full copies still work"
      return 2
    fi
    log "reader could not follow the server from $first; retrying next tick"
    return 1
  fi
  log "reader started from $first (pid $READER_PID)${said:+; $said}"
}

# Ships anything whose local copy differs in size from the repository's.
#
# Size, not presence, and this is the difference between a recovery window and
# the appearance of one. A log is uploaded while it is still the file the
# server is writing, so what lands is a prefix; when it rotates, the reader
# appends the rest locally and the file is complete — but a presence test calls
# it already shipped and the tail never goes up. Measured: every file in the
# repository stopped at 379 bytes while the server's held 423 and 649, and a
# restore that replayed them lost a committed row and reported success.
#
# A closed log goes up compressed, once, when compression is configured — and
# only from a local copy exactly the size the server reports for it, which is
# what tells a whole log from one the reader is still re-fetching after a
# restart. The active log stays a plain prefix extended each tick; once it
# closes, its compressed copy replaces it.
upload() {
  local f local_size remote_size active
  active="$(server_active)"
  for f in $(ls -1 "$SPOOL" 2>/dev/null | grep -E '^binlog\.[0-9]+$' | sort); do
    local_size="$(stat -c%s "$SPOOL/$f" 2>/dev/null || echo 0)"
    repo_has_zst "$f" && continue
    if [ -n "$COMPRESS" ] && [ -n "$active" ] && [ "$f" != "$active" ] \
       && [ "$local_size" = "$(server_size "$f")" ]; then
      if zstd -q -3 -T2 -c "$SPOOL/$f" | rc rcat "$REMOTE/$f.zst" --s3-no-check-bucket 2>&1 | sed 's/^/  rclone: /'; then
        continue
      fi
      log "could not ship $f compressed; it stays on the server until a later tick does"
      continue
    fi
    remote_size="$(repo_plain_size "$f")"
    # Absent, or the local copy has grown past it. NEVER when the local copy
    # is shorter: the spool is the container's writable layer and is empty
    # after a restart, so the reader re-downloads from the floor and a
    # half-fetched log would otherwise be written over the complete object
    # already in the repository. `mariadb-binlog` replays a truncated file
    # without complaining, so a restore inside that window is silently wrong.
    if [ -n "$remote_size" ] && [ "$local_size" -le "$remote_size" ]; then
      continue
    fi
    # `--local-no-check-updated` because the newest log is being appended to
    # while it is read: without it the end-of-transfer size check can call the
    # transfer corrupt, delete the object and retry for as long as writes
    # continue. With it the object is an exact prefix, which is what the next
    # tick extends.
    rc copyto "$SPOOL/$f" "$REMOTE/$f" --s3-no-check-bucket \
      --local-no-check-updated 2>&1 | sed 's/^/  rclone: /'
  done
}

# Confirmed means object storage listed it back, not that an upload command
# exited zero. The difference is the whole point of the purge rule below.
last_confirmed() {
  printf '%s\n' "$REPO_LIST" | awk -F';' 'NF==2{sub(/\.zst$/, "", $2); print $2}' \
    | sort \
    | tail -1
}

# A plain copy is redundant once its compressed one is listed back.
drop_plain_duplicates() {
  local f
  for f in $(printf '%s\n' "$REPO_LIST" | awk -F';' '
      { n = $2; if (sub(/\.zst$/, "", n)) zst[n] = 1; else plain[n] = 1 }
      END { for (n in plain) if (n in zst) print n }'); do
    rc deletefile "$REMOTE/$f" >/dev/null 2>&1
  done
}

# Purges only what is both confirmed in object storage and not needed by the
# oldest retained base backup. With no base at all, nothing is purged: binary
# logs with no base to replay onto are not a recovery window, and deleting them
# would trade a disk that fills for a window that lies.
purge_shipped() {
  local confirmed floor
  confirmed="$(last_confirmed)"
  [ -z "$confirmed" ] && return 0

  floor="$(purge_floor)"
  if [ -z "$floor" ]; then
    log "not purging: no base backup is in the repository, so shipped logs have nothing to be replayed onto"
    return 0
  fi
  # Never past the base's own starting log, and never the active one: purge is
  # exclusive of its argument, so this keeps `floor` itself on the server.
  if [ "$floor" \< "$confirmed" ] || [ "$floor" = "$confirmed" ]; then
    [ "$floor" = "$(printf '%s\n' "$SERVER_LOGS" | head -1 | awk '{print $1}')" ] && return 0
    mysql_cmd "PURGE BINARY LOGS TO '$floor'" >/dev/null
    log "purged server binary logs up to $floor (confirmed in object storage: $confirmed)"
  fi
}

# The spool is the container's own writable layer, and `--raw --stop-never`
# mirrors every log the server has ever had into it. Without this it grows
# until the node evicts the pod for disk pressure — which restarts the
# database, the outcome this companion exists never to cause.
#
# A file goes only once the repository holds it at the SAME size.
#
# The spool is the container's own writable layer, and `--raw --stop-never`
# mirrors every log the server has ever had into it. Without pruning it grows
# until the node evicts the pod for disk pressure — which restarts the
# database, the outcome this companion exists never to cause. Matching on size
# rather than presence is what keeps pruning from deleting the local copy of a
# log whose tail has not been shipped yet.
prune_spool() {
  local newest f local_size remote_size
  newest="$(ls -1 "$SPOOL" 2>/dev/null | grep -E '^binlog\.[0-9]+$' | sort | tail -1)"
  [ -z "$newest" ] && return 0
  for f in $(ls -1 "$SPOOL" 2>/dev/null | grep -E '^binlog\.[0-9]+$' | sort); do
    # The newest is still being appended to; kept until something newer exists.
    [ "$f" = "$newest" ] && continue
    if repo_has_zst "$f"; then
      rm -f "$SPOOL/$f"
      continue
    fi
    local_size="$(stat -c%s "$SPOOL/$f" 2>/dev/null || echo 0)"
    remote_size="$(repo_plain_size "$f")"
    [ -n "$remote_size" ] && [ "$local_size" = "$remote_size" ] && rm -f "$SPOOL/$f"
  done
}

# What an operator needs to see before a restore proves it, and what an alert
# would fire on: how far the shipped edge is behind the server's own.
report_lag() {
  local server_newest shipped_newest unshipped
  server_newest="$(server_active)"
  shipped_newest="$(last_confirmed)"
  unshipped="$(ls -1 "$SPOOL" 2>/dev/null | grep -cE '^binlog\.[0-9]+$')"
  # The name alone says nothing about completeness: a repository object that
  # stopped at a prefix of its log carries the same name as the whole file.
  # A compressed copy is whole by construction.
  local edge_local edge_remote
  edge_local="$(stat -c%s "$SPOOL/$shipped_newest" 2>/dev/null || echo '')"
  edge_remote="$(repo_plain_size "$shipped_newest")"
  log "server=$server_newest shipped=$shipped_newest (${edge_remote:-?} bytes) spooled=$unshipped"
  if [ -n "$server_newest" ] && [ -z "$shipped_newest" ]; then
    log "WARNING: nothing has reached object storage — every binary log since the last confirmed one exists only on this cluster, and the server is holding them all"
  # Only a CLOSED log is expected to be whole. The active one is a prefix by
  # definition — it is re-uploaded each tick as the server appends to it — so
  # warning about it would fire on almost every tick of a busy database, and a
  # warning that is always on is one nobody reads when it finally means
  # something.
  elif [ "$server_newest" != "$shipped_newest" ] \
       && [ -n "$edge_local" ] && [ -n "$edge_remote" ] \
       && [ "$edge_local" != "$edge_remote" ]; then
    log "WARNING: $shipped_newest is $edge_remote bytes in object storage against $edge_local locally — the shipped copy is a prefix and a restore through it would stop early"
  fi
  if [ -n "$server_newest" ] && [ -n "$shipped_newest" ] && [ "$server_newest" != "$shipped_newest" ]; then
    log "WARNING: the shipped edge is behind the server — the recoverable window ends at $shipped_newest"
  fi
}

trap 'log "stopping"; kill "${READER_PID:-0}" 2>/dev/null; exit 0' TERM INT

log "started; idle until a backup policy provides a destination"
ANNOUNCED=""
REPO_LIST=""
SERVER_LOGS=""
FLUSHED_AT=""
COMPRESS=""

while true; do
  # Idle rather than exit, for the reason above: kubelet would read an exit as
  # a crash and take the database's pod out of its Service.
  if [ -z "$DBPW" ]; then
    log "no database password in this pod's environment; nothing can be shipped"
    sleep "$TICK"
    continue
  fi

  if ! load_config; then
    # Not an error: most of these containers spend their whole life here,
    # because most databases are never given a backup policy.
    if [ -n "$ANNOUNCED" ]; then
      log "destination removed — shipping stopped, the database is untouched"
      kill "${READER_PID:-0}" 2>/dev/null
      READER_PID=""
      ANNOUNCED=""
    fi
    sleep "$TICK"
    continue
  fi

  # A new repository — encryption turned on, or another destination — holds
  # none of the logs already shipped. Restarting the reader makes it fetch
  # again from the new repository's floor, which the server still retains,
  # instead of carrying on past logs the new repository never received.
  if [ -n "$ANNOUNCED" ] && [ "$ANNOUNCED" != "$REMOTE" ]; then
    log "repository changed to $REMOTE${FLUI_ENCRYPTION:+ ($FLUI_ENCRYPTION)} — following the server again from its floor"
    kill "${READER_PID:-0}" 2>/dev/null
    READER_PID=""
    ANNOUNCED=""
  fi
  if [ -z "$ANNOUNCED" ]; then
    log "shipping $FLUI_APP_ID to $REMOTE${FLUI_ENCRYPTION:+ ($FLUI_ENCRYPTION)} every ${TICK}s"
    ANNOUNCED="$REMOTE"
  fi

  if [ -z "${READER_PID:-}" ] || ! kill -0 "$READER_PID" 2>/dev/null; then
    # Not fatal and not silent: a database that is restarting, or not up yet,
    # is the normal reason to be here.
    start_reader
    started=$?
    if [ "$started" -ne 0 ]; then
      [ "$started" -eq 2 ] || log "database not reachable yet; retrying in ${TICK}s"
      sleep "$TICK"
      continue
    fi
  fi

  # Closes the active log so it becomes immutable and uploadable, which keeps
  # each file to about one tick of writes. Only when something was written
  # since the last rotation: a rotation of an idle server is an empty log, and
  # a quiet database would otherwise add one object to the repository every
  # tick, for nothing.
  flush_if_written

  refresh_server_logs
  refresh_repo_list
  # One reading of the floor for the whole tick: the server purge and the
  # repository prune must not disagree about which bases exist.
  OLDEST_START="$(oldest_base_start)"

  upload
  refresh_repo_list
  drop_plain_duplicates
  purge_shipped
  prune_repository "$OLDEST_START"
  prune_spool
  report_lag

  sleep "$TICK"
done
