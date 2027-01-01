import {
  MOST_NAME_SERVERS,
  NameServersChoice,
  PROVIDER_NAME_SERVERS,
  PUBLIC_NAME_SERVERS,
} from '../infrastructure/clusters/utils/name-servers.core';

/** Where the images of Flui come from: a name every server has to find. */
export const TRIED_NAME = 'ghcr.io';

const QUESTION = [
  String.raw`\x46\x4c\x01\x00\x00\x01\x00\x00\x00\x00\x00\x00`,
  ...TRIED_NAME.split('.').map(
    (label) =>
      String.raw`\x` + label.length.toString(16).padStart(2, '0') + label,
  ),
  String.raw`\x00\x00\x01\x00\x01`,
].join('');

/**
 * Asks one name server for a real name, over UDP as every program does, and
 * then over TCP. Written with what every server has: `dig` is not there on a
 * small image, and an open port says nothing about the answers behind it.
 */
export const ASK_SHELL = `flui_dns_asked() {
  command -v bash >/dev/null 2>&1 || return 2
  for flui_try in 1 2; do
    flui_said=$(timeout 3 bash -c 'exec 3<>"/dev/udp/$1/53" && printf "${QUESTION}" >&3 && dd bs=512 count=1 <&3 2>/dev/null' _ "$1" 2>/dev/null | od -An -v -tx1 | tr -d ' \\n')
    flui_dns_good "$flui_said" && return 0
  done
  flui_said=$(timeout 4 bash -c 'exec 3<>"/dev/tcp/$1/53" && printf "\\x00\\x${questionLength()}${QUESTION}" >&3 && dd bs=1 count=14 <&3 2>/dev/null' _ "$1" 2>/dev/null | od -An -v -tx1 | tr -d ' \\n')
  flui_dns_good "\${flui_said#????}"
}
flui_dns_good() {
  case "$1" in
    464c????00010000*) return 1 ;;
    464c[89a-f]??00001*) return 0 ;;
  esac
  return 1
}
`;

function questionLength(): string {
  const bytes = 12 + TRIED_NAME.length + 2 + 4;
  return bytes.toString(16).padStart(2, '0');
}

/** The files of a server, which the tests put elsewhere. */
const PLACES = `FLUI_DNS_PIN=\${FLUI_DNS_PIN:-/etc/systemd/resolved.conf.d/99-flui-dns.conf}
FLUI_DNS_PODS=\${FLUI_DNS_PODS:-/etc/rancher/flui-resolv.conf}
FLUI_DNS_K3S=\${FLUI_DNS_K3S:-/etc/rancher/k3s/config.yaml.d/60-flui-names.yaml}
FLUI_DNS_UNITS=\${FLUI_DNS_UNITS:-/etc/systemd/system}
FLUI_DNS_KEPT=\${FLUI_DNS_KEPT:-/var/lib/flui/name-servers}
FLUI_DNS_OWN=\${FLUI_DNS_OWN:-/run/systemd/resolve/resolv.conf}
FLUI_DNS_SYSTEM=\${FLUI_DNS_SYSTEM:-/etc/resolv.conf}
`;

const TWINS = Object.entries(PUBLIC_NAME_SERVERS)
  .map(([address, { ipv6 }]) => `    ${address}) echo ${ipv6} ;;`)
  .join('\n');

/**
 * Puts the IPv6 address of the same service ahead of the ones chosen, on a
 * server that reaches it. A server losing a few IPv4 packets loses one lookup
 * in thirty, and every lost lookup is an image download that fails. Only when
 * there is room under the system's limit, so no chosen server is pushed out,
 * and never for one that is not public: nobody knows another address of it.
 */
export const IPV6_RESOLVERS_STEP = `flui_dns_twin() {
  case "$1" in
${TWINS}
  esac
}
DNS_PIN=\${FLUI_DNS_PIN:-/etc/systemd/resolved.conf.d/99-flui-dns.conf}
if [ -f "$DNS_PIN" ] && ip -6 route show default 2>/dev/null | grep -q . \\
  && command -v bash >/dev/null 2>&1; then
  asked=$(sed -n 's/^DNS=//p' "$DNS_PIN" | head -n 1)
  first=
  case "$asked" in
    *:*) ;;
    *) if [ "$(echo "$asked" | wc -w)" -lt ${MOST_NAME_SERVERS} ]; then
      for one in $asked; do
        twin=$(flui_dns_twin "$one")
        [ -n "$twin" ] || continue
        if timeout 5 bash -c 'exec 3<>"/dev/tcp/$1/53"' _ "$twin" 2>/dev/null; then first=$twin; break; fi
      done
    fi ;;
  esac
  if [ -n "$first" ]; then
    awk -v first="$first" '/^DNS=/ { sub(/^DNS=/, "DNS=" first " ") } { print }' "$DNS_PIN" > "$DNS_PIN.flui" \\
      && mv "$DNS_PIN.flui" "$DNS_PIN" \\
      && systemctl restart systemd-resolved \\
      && log "names resolve through IPv6 resolvers first"
  fi
fi
`;

export const NAME_SERVER_METRIC = 'flui_node_name_server_answers';
export const OWN_NAME_SERVERS_METRIC = 'flui_node_name_servers_own';

/**
 * Which name servers this server uses and whether each answers it. Position 0
 * is one only the system asks, the IPv6 address Flui adds; the others are what
 * its applications ask too, in order.
 */
export const NAME_SERVERS_CHECK_SHELL = `${ASK_SHELL}${PLACES}flui_dns_list() { sed -n 's/^nameserver[[:space:]]*\\([^[:space:]]*\\).*/\\1/p' "$1" 2>/dev/null | head -n ${MOST_NAME_SERVERS}; }
names_own=0
names_file=$FLUI_DNS_PODS
if [ ! -e "$names_file" ] || [ -L "$names_file" ]; then
  names_own=1
  if [ ! -e "$names_file" ]; then
    names_file=$FLUI_DNS_OWN
    [ -s "$names_file" ] || names_file=$FLUI_DNS_SYSTEM
  fi
fi
name_lines=
if command -v bash >/dev/null 2>&1; then
  place=0
  for one in $(flui_dns_list "$names_file"); do
    place=$((place + 1))
    if flui_dns_asked "$one"; then answers=1; else answers=0; fi
    name_lines="\${name_lines}${NAME_SERVER_METRIC}{address=\\"$one\\",position=\\"$place\\"} $answers
"
  done
  for one in $(sed -n 's/^DNS=//p' "$FLUI_DNS_PIN" 2>/dev/null | head -n 1); do
    case "$one" in *:*) ;; *) continue ;; esac
    if flui_dns_asked "$one"; then answers=1; else answers=0; fi
    name_lines="\${name_lines}${NAME_SERVER_METRIC}{address=\\"$one\\",position=\\"0\\"} $answers
"
  done
fi
`;

/** One line per address: `ASKED <address> yes` or `no`. */
export function askScript(addresses: string[]): string {
  return `${ASK_SHELL}for one in ${addresses.join(' ')}; do
  if flui_dns_asked "$one"; then echo "ASKED $one yes"; else echo "ASKED $one no"; fi
done
`;
}

/**
 * The same question to the ones the provider gives this server, while others
 * are in use: each network card still knows them.
 */
export const ASK_OWN_SCRIPT = `${ASK_SHELL}given=$(resolvectl dns 2>/dev/null | sed -n 's/^Link [^:]*: *//p' | tr ' ' '\\n' | grep -vE '^(127\\.|169\\.254\\.|.*:|$)')
[ -n "$given" ] || given=$(sed -n 's/^nameserver[[:space:]]*//p' /etc/resolv.conf | grep -vE '^(127\\.|169\\.254\\.|.*:|$)')
good=no
for one in $given; do
  if flui_dns_asked "$one"; then good=yes; break; fi
done
echo "ASKED ${PROVIDER_NAME_SERVERS} $good"
`;

export function parseAsked(said: string): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const line of said.split('\n')) {
    const asked = /^ASKED (\S+) (yes|no)$/.exec(line.trim());
    if (asked) out[asked[1]] = asked[2] === 'yes';
  }
  return out;
}

const PUT_BACK = `flui_put_back() {
  for one in "pin $FLUI_DNS_PIN" "pods $FLUI_DNS_PODS" "k3s $FLUI_DNS_K3S"; do
    was="$KEPT/\${one%% *}"
    is=\${one#* }
    rm -f "$is"
    if [ -e "$was" ] || [ -L "$was" ]; then cp -P "$was" "$is"; fi
  done
  flui_names_again
}
flui_names_again() {
  if flui_has_resolved; then
    systemctl reset-failed systemd-resolved >/dev/null 2>&1
    systemctl restart systemd-resolved
  fi
}
flui_has_resolved() {
  systemctl is-active systemd-resolved >/dev/null 2>&1 || systemctl is-enabled systemd-resolved >/dev/null 2>&1
}
`;

const SETUP = (changeId: string) => `set -u
umask 022
log() { echo "[flui-names] $*"; }
${PLACES}KEPT="$FLUI_DNS_KEPT/${changeId}"
${PUT_BACK}`;

/**
 * Changes the name servers of one server and undoes it by itself when names
 * stop resolving there. Two files say who is asked: one for the system, one
 * the applications get, which K3s reads anew for every application it starts.
 * That is why K3s does not restart. A server set up before that second file
 * existed is told about it for its next start.
 *
 * The last line says how it went: CHANGED, or BACK with the reason. Run twice
 * for the same change it keeps the copies of the first time.
 */
export function changeScript(
  changeId: string,
  choice: NameServersChoice,
): string {
  const servers = choice.source === 'addresses' ? choice.servers : [];
  return `${SETUP(changeId)}${ASK_SHELL}
back() { flui_put_back; echo "BACK $*"; exit 0; }
if [ ! -d "$KEPT" ]; then
  rm -rf "$FLUI_DNS_KEPT"
  mkdir -p "$KEPT.part" || { echo "BACK its disk cannot be written"; exit 0; }
  for one in "pin $FLUI_DNS_PIN" "pods $FLUI_DNS_PODS" "k3s $FLUI_DNS_K3S"; do
    is=\${one#* }
    if [ -e "$is" ] || [ -L "$is" ]; then cp -P "$is" "$KEPT.part/\${one%% *}"; fi
  done
  mv "$KEPT.part" "$KEPT"
fi
mkdir -p "$(dirname "$FLUI_DNS_PODS")"
${servers.length ? writeChosen(servers) : WRITE_OWN}
if ! cat "$FLUI_DNS_UNITS"/k3s.service "$FLUI_DNS_UNITS"/k3s-agent.service 2>/dev/null | grep -q -- "$FLUI_DNS_PODS"; then
  mkdir -p "$(dirname "$FLUI_DNS_K3S")"
  echo "resolv-conf: $FLUI_DNS_PODS" > "$FLUI_DNS_K3S"
  echo LATER
fi
one_answers() {
  for one in $(sed -n 's/^nameserver[[:space:]]*//p' "$FLUI_DNS_PODS"); do
    if flui_dns_asked "$one"; then return 0; fi
  done
  return 1
}
names=no
for flui_try in 1 2 3 4; do
  if timeout 8 getent ahostsv4 ${TRIED_NAME} >/dev/null 2>&1 && one_answers; then names=yes; break; fi
  sleep 2
done
[ "$names" = yes ] || back "names stopped resolving"
if [ -x /usr/local/lib/flui/node-status.sh ]; then /usr/local/lib/flui/node-status.sh >/dev/null 2>&1; fi
echo CHANGED
`;
}

function writeChosen(servers: string[]): string {
  return `for one in ${servers.join(' ')}; do echo "nameserver $one"; done > "$FLUI_DNS_PODS.flui"
mv "$FLUI_DNS_PODS.flui" "$FLUI_DNS_PODS" || back "its disk cannot be written"
if flui_has_resolved; then
  mkdir -p "$(dirname "$FLUI_DNS_PIN")"
  printf '[Resolve]\\nDNS=%s\\nFallbackDNS=\\nDomains=~.\\n' "${servers.join(' ')}" > "$FLUI_DNS_PIN.flui"
  mv "$FLUI_DNS_PIN.flui" "$FLUI_DNS_PIN" || back "its disk cannot be written"
  flui_names_again
fi
${IPV6_RESOLVERS_STEP}`;
}

/** An address on 169.254 only answers the server: an application asking it gets nothing. */
const WRITE_OWN = `rm -f "$FLUI_DNS_PIN"
flui_names_again
own=
for file in "$FLUI_DNS_OWN" "$FLUI_DNS_SYSTEM"; do
  if grep -E '^nameserver[[:space:]]' "$file" 2>/dev/null | grep -qvE '[[:space:]](127\\.|169\\.254\\.|::1)'; then own=$file; break; fi
done
[ -n "$own" ] || back "its provider gives no name server applications can reach"
if grep -qE '^nameserver[[:space:]]+(127\\.|169\\.254\\.|::1)' "$own"; then
  grep -E '^nameserver[[:space:]]' "$own" | grep -vE '[[:space:]](127\\.|169\\.254\\.|::1)' > "$FLUI_DNS_PODS.flui"
  mv "$FLUI_DNS_PODS.flui" "$FLUI_DNS_PODS"
else
  ln -sfn "$own" "$FLUI_DNS_PODS"
fi`;

/** Puts one server back as it was before this change; nothing to do when it never got there. */
export function undoScript(changeId: string): string {
  return `${SETUP(changeId)}
if [ -d "$KEPT" ]; then flui_put_back; fi
if [ -x /usr/local/lib/flui/node-status.sh ]; then /usr/local/lib/flui/node-status.sh >/dev/null 2>&1; fi
echo UNDONE
`;
}

export type ServerAnswer =
  | { kind: 'changed'; later: boolean }
  | { kind: 'back'; why: string }
  | { kind: 'undone' }
  | { kind: 'unclear'; said: string };

export function parseServerAnswer(said: string): ServerAnswer {
  const lines = said.split('\n').map((line) => line.trim());
  const back = lines.find((line) => line.startsWith('BACK '));
  if (back) return { kind: 'back', why: back.slice('BACK '.length) };
  if (lines.includes('CHANGED')) {
    return { kind: 'changed', later: lines.includes('LATER') };
  }
  if (lines.includes('UNDONE')) return { kind: 'undone' };
  return { kind: 'unclear', said: said.trim().slice(-200) };
}
