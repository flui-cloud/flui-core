import {
  DEFAULT_NAME_SERVERS,
  NameServersChoice,
  PROVIDER_NAME_SERVERS,
} from '../infrastructure/clusters/utils/name-servers.core';
import { hostPod } from './host-pod.core';
import {
  ASK_SHELL,
  GIVEN_SHELL,
  NAMES_IN_USE,
  PLACES,
} from './name-servers-ask.scripts';

/** Where the cluster's own DNS answers on every K3s cluster. */
const CLUSTER_DNS_ADDRESS = '10.43.0.10';
const KUBECTL = 'k3s kubectl';

/**
 * Read over SSH when the API does not answer: who this server asks, who it
 * asked before the last change, and which of them answer. Changes nothing.
 */
export const LOOK_SCRIPT = `${ASK_SHELL}${PLACES}${NAMES_IN_USE}${GIVEN_SHELL}
flui_tell() { if flui_dns_asked "$2"; then echo "$1 $2 yes"; else echo "$1 $2 no"; fi; }
flui_tell_own() { if flui_given_answers; then echo "$1 ${PROVIDER_NAME_SERVERS} yes"; else echo "$1 ${PROVIDER_NAME_SERVERS} no"; fi; }
for one in $(flui_dns_list "$names_file"); do flui_tell NOW "$one"; done
kept=$(ls -td "$FLUI_DNS_KEPT"/*/ 2>/dev/null | grep -v '\\.part/$' | head -n 1)
if [ -n "$kept" ]; then
  if [ -f "$kept/pods" ] && [ ! -L "$kept/pods" ]; then
    for one in $(flui_dns_list "$kept/pods"); do flui_tell EARLIER "$one"; done
  else
    flui_tell_own EARLIER
  fi
fi
for one in ${DEFAULT_NAME_SERVERS.servers.join(' ')}; do flui_tell STANDARD "$one"; done
flui_tell CLUSTER ${CLUSTER_DNS_ADDRESS}
echo LOOKED
`;

export interface Answering {
  address: string;
  answers: boolean;
}

export interface RescueLook {
  now: Answering[];
  earlier: Answering[];
  standard: Answering[];
  /** Whether the cluster's own DNS, which applications ask, finds names. */
  cluster: boolean;
}

/** Null when the server did not get to the end. */
export function parseLook(said: string): RescueLook | null {
  const lines = said.split('\n').map((line) => line.trim());
  if (!lines.includes('LOOKED')) return null;
  const of = (kind: string): Answering[] =>
    lines
      .map((line) => line.split(' '))
      .filter(([what, address]) => what === kind && !!address)
      .map(([, address, answers]) => ({ address, answers: answers === 'yes' }));
  return {
    now: of('NOW'),
    earlier: of('EARLIER'),
    standard: of('STANDARD'),
    cluster: of('CLUSTER').some((one) => one.answers),
  };
}

export type RescuePlan =
  /** Names are found: nothing to put back. */
  | { kind: 'fine' }
  /** The server finds names and the cluster's own DNS does not: it only has to start again. */
  | { kind: 'restart' }
  | { kind: 'change'; choice: NameServersChoice; why: 'earlier' | 'standard' }
  /** Nobody answers this server: another choice would not help. */
  | { kind: 'nobody' };

const any = (all: Answering[]): boolean => all.some((one) => one.answers);

const choiceIn = (all: Answering[]): NameServersChoice =>
  all.some((one) => one.address === PROVIDER_NAME_SERVERS)
    ? { source: 'provider' }
    : { source: 'addresses', servers: all.map((one) => one.address) };

/** The ones from before the last change when they answer, or else the standard ones. */
export function rescuePlan(look: RescueLook): RescuePlan {
  if (any(look.now)) return { kind: look.cluster ? 'fine' : 'restart' };
  if (any(look.earlier)) {
    return { kind: 'change', choice: choiceIn(look.earlier), why: 'earlier' };
  }
  if (any(look.standard)) {
    return { kind: 'change', choice: DEFAULT_NAME_SERVERS, why: 'standard' };
  }
  return { kind: 'nobody' };
}

/** `SERVER <name> ready|away` for every other server of the cluster, as the cluster itself knows them. */
export const OTHER_SERVERS_SCRIPT = `me=$(hostname | tr 'A-Z' 'a-z')
${KUBECTL} get nodes --request-timeout=20s --no-headers 2>/dev/null | while read -r name state _; do
  [ "$name" = "$me" ] && continue
  case "$state" in Ready*) echo "SERVER $name ready" ;; *) echo "SERVER $name away" ;; esac
done
if ${KUBECTL} get --raw /readyz --request-timeout=20s >/dev/null 2>&1; then echo ANSWERS; else echo SILENT; fi
`;

export interface OtherServers {
  /** False when the cluster software does not answer on this server. */
  answers: boolean;
  ready: string[];
  away: string[];
}

export function parseOthers(said: string): OtherServers {
  const lines = said.split('\n').map((line) => line.trim().split(' '));
  const named = (state: string) =>
    lines
      .filter(([what, , is]) => what === 'SERVER' && is === state)
      .map(([, name]) => name);
  return {
    answers: lines.some(([what]) => what === 'ANSWERS'),
    ready: named('ready'),
    away: named('away'),
  };
}

/**
 * Runs a script on another server of the cluster from this one, the way the
 * API does: nothing has to be downloaded, and no way into that server is needed.
 */
export function throughTheCluster(
  name: string,
  server: string,
  script: string,
): string {
  const pod = hostPod(name, server, script);
  const at = `-n ${pod.metadata?.namespace}`;
  return `${KUBECTL} create -f - >/dev/null <<'FLUI_POD' || exit 1
${JSON.stringify(pod)}
FLUI_POD
state=
for i in $(seq 1 120); do
  state=$(${KUBECTL} get pod ${name} ${at} -o jsonpath='{.status.phase}' 2>/dev/null)
  case "$state" in Succeeded|Failed) break ;; esac
  sleep 2
done
${KUBECTL} logs ${name} ${at}
${KUBECTL} delete pod ${name} ${at} --wait=false >/dev/null 2>&1
`;
}

/** The cluster's own DNS reads who to ask when it starts. `NAMES yes` once applications find names. */
export const CLUSTER_DNS_AGAIN_SCRIPT = `${ASK_SHELL}
${KUBECTL} -n kube-system rollout restart deployment/coredns >/dev/null
${KUBECTL} -n kube-system rollout status deployment/coredns --timeout=120s >/dev/null
for i in 1 2 3 4 5; do
  if flui_dns_asked ${CLUSTER_DNS_ADDRESS}; then echo "NAMES yes"; exit 0; fi
  sleep 2
done
echo "NAMES no"
`;

/** Read whole before it starts, so nothing in it can eat the rest of it from the input. */
export const readWhole = (script: string): string =>
  `flui_main() {\n${script}\n}\nflui_main </dev/null\n`;
