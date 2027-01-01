import {
  MOST_NAME_SERVERS,
  NameServersChoice,
  PUBLIC_NAME_SERVERS,
} from '../infrastructure/clusters/utils/name-servers.core';
import { ASK_SHELL, PLACES, RESCUED } from './name-servers-ask.scripts';
import { TRIED_NAME } from './tried-names.core';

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
  names: string[] = [TRIED_NAME],
): string {
  const servers = choice.source === 'addresses' ? choice.servers : [];
  return `${SETUP(changeId)}${ASK_SHELL}
back() { flui_put_back; echo "BACK $*"; exit 0; }
if [ -e "${RESCUED}" ]; then echo RESCUED; exit 0; fi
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
all_found() {
  for lost in ${names.join(' ')}; do timeout 8 getent ahostsv4 "$lost" >/dev/null 2>&1 || return 1; done
  lost=
}
names=no
for flui_try in 1 2 3 4; do
  if all_found && one_answers; then names=yes; break; fi
  sleep 2
done
[ "$names" = yes ] || back "\${lost:-names} stopped being found"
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

/** The same change made by hand over SSH; one the API left half way stops here. */
export function rescueScript(
  changeId: string,
  choice: NameServersChoice,
): string {
  return `${PLACES}rm -f "${RESCUED}"
${changeScript(changeId, choice)}: > "${RESCUED}"
`;
}

/** Whether a rescue came after this change started. */
export const ASK_RESCUED_SCRIPT = `${PLACES}if [ -e "${RESCUED}" ]; then echo RESCUED; fi
`;

export type ServerAnswer =
  | { kind: 'changed'; later: boolean }
  | { kind: 'back'; why: string }
  | { kind: 'undone' }
  /** Somebody put name servers back over SSH after this change started. */
  | { kind: 'rescued' }
  | { kind: 'unclear'; said: string };

export function parseServerAnswer(said: string): ServerAnswer {
  const lines = said.split('\n').map((line) => line.trim());
  if (lines.includes('RESCUED')) return { kind: 'rescued' };
  const back = lines.find((line) => line.startsWith('BACK '));
  if (back) return { kind: 'back', why: back.slice('BACK '.length) };
  if (lines.includes('CHANGED')) {
    return { kind: 'changed', later: lines.includes('LATER') };
  }
  if (lines.includes('UNDONE')) return { kind: 'undone' };
  return { kind: 'unclear', said: said.trim().slice(-200) };
}
