#!/bin/bash
# From 11.4 the tools of MariaDB want TLS from every server, and a server before
# 11.4 has none unless it is given a certificate: no backup of it could be taken.
#
# Nothing changes for a server that has TLS. One that says it has none is spoken
# to without: it is in the same pod, on loopback. The option only stops asking
# for TLS, so the same server uses it again once it has it.
OPTIONS="${FLUI_NO_TLS_FILE:-/etc/mysql/mariadb.conf.d/90-flui-server-without-tls.cnf}"
HOST="${1:-127.0.0.1}"
PORT="${2:-3306}"

say() { echo "this MariaDB has no TLS, so its backups are read from it without, inside its own pod" >&2; }

if [ -e "$OPTIONS" ]; then say; exit 0; fi
ask() { mariadb "$@" -h "$HOST" -P "$PORT" -uroot -p"${MARIADB_ROOT_PASSWORD:-}" -N -B -e 'SELECT @@have_ssl' 2>/dev/null; }
ask >/dev/null && exit 0
case "$(ask --skip-ssl-verify-server-cert)" in
  DISABLED | NO) ;;
  *) exit 0 ;;
esac
printf '[client]\nskip-ssl-verify-server-cert\n\n[mariadb-backup]\nskip-ssl-verify-server-cert\n' > "$OPTIONS.$$" \
  && mv "$OPTIONS.$$" "$OPTIONS" \
  && say
exit 0
