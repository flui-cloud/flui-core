import {
  MOST_NAME_SERVERS,
  PROVIDER_NAME_SERVERS,
} from '../infrastructure/clusters/utils/name-servers.core';
import { Asked } from './name-servers-change.core';
import { TRIED_NAME } from './tried-names.core';

const byte = (value: number): string =>
  String.raw`\x` + value.toString(16).padStart(2, '0');

/** From here on `flui_dns_asked` asks for this name. */
const askingFor = (name: string): string => {
  const question = [
    String.raw`\x46\x4c\x01\x00\x00\x01\x00\x00\x00\x00\x00\x00`,
    ...name.split('.').map((label) => byte(label.length) + label),
    String.raw`\x00\x00\x01\x00\x01`,
  ].join('');
  const length = 12 + name.length + 2 + 4;
  return `flui_question='${question}'
flui_length='${byte(length >> 8)}${byte(length & 255)}'
`;
};

/**
 * Asks one name server for a real name, over UDP as every program does, and
 * then over TCP. Written with what every server has: `dig` is not there on a
 * small image, and an open port says nothing about the answers behind it.
 * An answer that there is no such name is taken at once.
 */
export const ASK_SHELL = `${askingFor(TRIED_NAME)}flui_dns_asked() {
  command -v bash >/dev/null 2>&1 || return 2
  for flui_try in 1 2; do
    flui_said=$(timeout 3 bash -c 'exec 3<>"/dev/udp/$2/53" && printf "$1" >&3 && dd bs=512 count=1 <&3 2>/dev/null' _ "$flui_question" "$1" 2>/dev/null | od -An -v -tx1 | tr -d ' \\n')
    flui_dns_good "$flui_said" && return 0
    case "$flui_said" in 464c???3* | 464c???000010000*) return 1 ;; esac
  done
  flui_said=$(timeout 4 bash -c 'exec 3<>"/dev/tcp/$2/53" && printf "$1" >&3 && dd bs=1 count=14 <&3 2>/dev/null' _ "$flui_length$flui_question" "$1" 2>/dev/null | od -An -v -tx1 | tr -d ' \\n')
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

/** The files of a server, which the tests put elsewhere. */
export const PLACES = `FLUI_DNS_PIN=\${FLUI_DNS_PIN:-/etc/systemd/resolved.conf.d/99-flui-dns.conf}
FLUI_DNS_PODS=\${FLUI_DNS_PODS:-/etc/rancher/flui-resolv.conf}
FLUI_DNS_K3S=\${FLUI_DNS_K3S:-/etc/rancher/k3s/config.yaml.d/60-flui-names.yaml}
FLUI_DNS_UNITS=\${FLUI_DNS_UNITS:-/etc/systemd/system}
FLUI_DNS_KEPT=\${FLUI_DNS_KEPT:-/var/lib/flui/name-servers}
FLUI_DNS_OWN=\${FLUI_DNS_OWN:-/run/systemd/resolve/resolv.conf}
FLUI_DNS_SYSTEM=\${FLUI_DNS_SYSTEM:-/etc/resolv.conf}
`;

/** Left by a rescue over SSH: a change that started before it must not go on. */
export const RESCUED = '$FLUI_DNS_KEPT/rescued';

/** A change that starts now knows what a rescue left. */
const NEW_CHANGE = `flui_started=$(date +%s)
${PLACES}rm -f "${RESCUED}"
`;

/** Sets `names_file` to who applications ask now, and `names_own` to whether the provider chose them. */
export const NAMES_IN_USE = `flui_dns_list() { sed -n 's/^nameserver[[:space:]]*\\([^[:space:]]*\\).*/\\1/p' "$1" 2>/dev/null | head -n ${MOST_NAME_SERVERS}; }
names_own=0
names_file=$FLUI_DNS_PODS
if [ ! -e "$names_file" ] || [ -L "$names_file" ]; then
  names_own=1
  if [ ! -e "$names_file" ]; then
    names_file=$FLUI_DNS_OWN
    [ -s "$names_file" ] || names_file=$FLUI_DNS_SYSTEM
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
export const NAME_SERVERS_CHECK_SHELL = `${ASK_SHELL}${PLACES}${NAMES_IN_USE}name_lines=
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

const NO_NEW_NAME_AFTER_S = 150;

/**
 * For each other name of this installation the server finds today, which of
 * the ones asked do not find it. A name nobody finds today is not held against
 * them, nor one there is no time left to ask about: a silent name server takes
 * ten seconds each time. `flui_finds <address>` says whether that one does.
 */
function askOthers(names: string[]): string {
  return `${NAMES_IN_USE}flui_today=
for had in $(flui_dns_list "$names_file"); do
  if flui_dns_asked "$had"; then flui_today="$flui_today $had"; fi
done
flui_late() { [ $(($(date +%s) - flui_started)) -gt ${NO_NEW_NAME_AFTER_S} ]; }
flui_found_today() {
  flui_late && return 1
  found=no; missed=no
  for had in $flui_today; do if flui_dns_asked "$had"; then found=yes; else missed=yes; fi; done
  [ "$found" = yes ]
}
${names
  .filter((name) => name !== TRIED_NAME)
  .map(
    (name) => `${askingFor(name)}if flui_found_today; then
  if [ "$missed" = yes ]; then echo "TODAY ${name} some"; else echo "TODAY ${name} all"; fi
  for one in $flui_answering; do flui_finds "$one" || echo "MISSES $one ${name}"; done
fi
`,
  )
  .join('')}`;
}

/** One line per address: `ASKED <address> yes` or `no`. Then the other names. */
export function askScript(
  addresses: string[],
  names: string[] = [TRIED_NAME],
): string {
  return `${NEW_CHANGE}${ASK_SHELL}flui_finds() { flui_dns_asked "$1"; }
flui_answering=
for one in ${addresses.join(' ')}; do
  if flui_dns_asked "$one"; then echo "ASKED $one yes"; flui_answering="$flui_answering $one"; else echo "ASKED $one no"; fi
done
${askOthers(names)}`;
}

/** The ones the provider gives this server, while others are in use: each network card still knows them. */
export const GIVEN_SHELL = `given=$(resolvectl dns 2>/dev/null | sed -n 's/^Link [^:]*: *//p' | tr ' ' '\\n' | grep -vE '^(127\\.|169\\.254\\.|.*:|$)')
[ -n "$given" ] || given=$(sed -n 's/^nameserver[[:space:]]*//p' /etc/resolv.conf | grep -vE '^(127\\.|169\\.254\\.|.*:|$)')
flui_given_answers() {
  for own in $given; do flui_dns_asked "$own" && return 0; done
  return 1
}
`;

/** The same questions to the ones the provider gives this server. */
export function askOwnScript(names: string[] = [TRIED_NAME]): string {
  return `${NEW_CHANGE}${ASK_SHELL}${GIVEN_SHELL}flui_finds() { flui_given_answers; }
flui_answering=
if flui_finds; then echo "ASKED ${PROVIDER_NAME_SERVERS} yes"; flui_answering=${PROVIDER_NAME_SERVERS}; else echo "ASKED ${PROVIDER_NAME_SERVERS} no"; fi
${askOthers(names)}`;
}

export function parseAsked(said: string): Asked {
  const out: Asked = { answers: {}, today: [], steady: [], misses: [] };
  for (const line of said.split('\n')) {
    const [what, first, second] = line.trim().split(' ');
    if (what === 'ASKED' && first) out.answers[first] = second === 'yes';
    if (what === 'TODAY' && first) {
      out.today.push(first);
      if (second === 'all') out.steady.push(first);
    }
    if (what === 'MISSES' && second) {
      out.misses.push({ address: first, name: second });
    }
  }
  return out;
}
