import { BYOS_INSTALL_LOG, BYOS_INSTALL_STOPPED } from './byos-install.util';

export const CLOUD_INIT_LOG = '/var/log/cloud-init-output.log';

export const BOOT_SCRIPT = '/var/lib/cloud/instance/scripts/part-001';
export const RERUN_UNIT = 'flui-bootstrap';
const RERUN_COUNT_FILE = '/var/lib/flui/install-reruns';
const RERUN_LOCK_FILE = '/var/lib/flui/install.lock';
const RERUN_LINE = '[Flui] Running the installation again';
export const MAX_INSTALL_RERUNS = 2;
const REASON_MAX_LENGTH = 300;

const INSTALLED =
  'if test -f /var/log/flui-bootstrap-complete || test -f /var/log/k3s-worker-ready; then echo platform-installed';
const STILL_INSTALLING = 'else echo platform-installing; fi';

// Anchored on the interpreter, or it would match the shell that carries this very command.
const RUNNING_SCRIPT =
  '^[^ ]*bash( -[a-z]+)* ([^ ]*/)?(k3s-(master|worker)-init.sh|part-001)( |$)';

// cloud-init can report an error of an earlier stage while the boot script has
// yet to run; result.json is written only once its last stage has ended.
const BOUGHT_SERVER_INSTALL_STATE = [
  INSTALLED,
  `elif systemctl is-active --quiet ${RERUN_UNIT} || pgrep -f '${RUNNING_SCRIPT}' >/dev/null; then echo platform-installing`,
  "elif test -f /run/cloud-init/result.json && cloud-init status 2>/dev/null | grep -q -E 'status: (done|error)'; then echo platform-stopped",
  STILL_INSTALLING,
].join('; ');

const INSTALL_ERRORS = String.raw`grep -aE '(ERROR|FATAL): |^\[Flui\] Running the installation again' ${CLOUD_INIT_LOG} | tail -n 40`;

// On a server of the person's own, cloud-init is the provider's and ended long
// before Flui arrived: only the install log Flui writes says it stopped.
const OWN_SERVER_INSTALL_STATE = [
  INSTALLED,
  `elif grep -qF '${BYOS_INSTALL_STOPPED}' ${BYOS_INSTALL_LOG} 2>/dev/null; then echo platform-stopped`,
  STILL_INSTALLING,
].join('; ');

export function installStateScript(ownServer: boolean): string {
  return ownServer ? OWN_SERVER_INSTALL_STATE : BOUGHT_SERVER_INSTALL_STATE;
}

export function platformInstallState(
  out: string | undefined,
): 'installed' | 'stopped' | 'installing' {
  if (out?.includes('platform-installed')) return 'installed';
  if (out?.includes('platform-stopped')) return 'stopped';
  return 'installing';
}

/** As cloud-init runs it: what the script leaves in the background outlives it. */
export function startInstall(): string {
  const append = `append:${CLOUD_INIT_LOG}`;
  return `systemd-run --unit=${RERUN_UNIT} --collect --property=KillMode=process --property=TasksMax=infinity --property=StandardOutput=${append} --property=StandardError=${append} /bin/bash ${BOOT_SCRIPT} >/dev/null 2>&1`;
}

/**
 * Run on a bought server that is not in the cluster yet: when its boot script
 * ended before the end, says why and starts it again. Checked, counted and
 * started on the server under one lock, so neither a retried job nor a
 * restarted API runs it once too often.
 * Never once K3s is there: from then on the server may hold data.
 */
export function resumeInstallScript(): string {
  return [
    `state() { ${BOUGHT_SERVER_INSTALL_STATE}; }`,
    '[ "$(state)" = platform-stopped ] || { echo install-goes-on; exit 0; }',
    `mkdir -p /var/lib/flui && exec 9> ${RERUN_LOCK_FILE} && flock -n 9 && [ "$(state)" = platform-stopped ] || { echo install-goes-on; exit 0; }`,
    INSTALL_ERRORS,
    'if [ -e /etc/rancher/k3s/k3s.yaml ]; then echo install-goes-on; exit 0; fi',
    'if [ -e /etc/systemd/system/k3s.service ] || [ -e /etc/systemd/system/k3s-agent.service ]; then echo install-has-k3s; exit 0; fi',
    `reruns=$(cat ${RERUN_COUNT_FILE} 2>/dev/null || echo 0)`,
    `if [ "$reruns" -ge ${MAX_INSTALL_RERUNS} ] || [ ! -f ${BOOT_SCRIPT} ]; then echo "install-given-up $((reruns + 1))"; exit 0; fi`,
    // The last run is over: a unit still loaded for it would only refuse the next one.
    `systemctl kill -s KILL ${RERUN_UNIT} >/dev/null 2>&1; systemctl reset-failed ${RERUN_UNIT} >/dev/null 2>&1`,
    `echo $((reruns + 1)) > ${RERUN_COUNT_FILE} &&`,
    `  echo "${RERUN_LINE} ($((reruns + 2)) of ${MAX_INSTALL_RERUNS + 1})" >> ${CLOUD_INIT_LOG} &&`,
    `  ${startInstall()} &&`,
    '  echo "install-restarted $((reruns + 2))" || echo install-goes-on',
  ].join('\n');
}

export interface InstallCheck {
  outcome: 'goes-on' | 'restarted' | 'has-k3s' | 'given-up';
  /** The server's own sentence; empty while the install goes on. */
  reason: string;
  /** The run just started, or how many there were. */
  run: number;
}

/** Run on the first server once K3s answers: whether what follows K3s ended before the end, and why. */
export function firstServerCheckScript(): string {
  return [
    `state=$(${BOUGHT_SERVER_INSTALL_STATE})`,
    '[ "$state" = platform-stopped ] || { echo "$state"; exit 0; }',
    INSTALL_ERRORS,
    'echo install-has-k3s',
  ].join('\n');
}

export function readInstallCheck(out: string | undefined): InstallCheck {
  const text = (out ?? '').trim();
  const [, outcome, run] =
    /(?:^|\n)install-(restarted|has-k3s|given-up)(?: (\d+))?$/.exec(text) ?? [];
  if (!outcome) return { outcome: 'goes-on', reason: '', run: 1 };
  return {
    outcome: outcome as InstallCheck['outcome'],
    reason: installFailure(text),
    run: Number(run ?? 1),
  };
}

/** The first error of the last run: the ones after it only say that what called it failed too. */
function installFailure(log: string): string {
  const lastRun = log.slice(Math.max(log.lastIndexOf(RERUN_LINE), 0));
  for (const line of lastRun.split('\n')) {
    const said = /^\[[^\]]+\]\s*(?:ERROR|FATAL):\s*(.+)$/.exec(
      // eslint-disable-next-line no-control-regex
      line.replaceAll(/\u001b\[[\d;]*m/g, '').trim(),
    );
    if (said) return cut(said[1]);
  }
  return `the install ended before the end (its log is ${CLOUD_INIT_LOG})`;
}

function cut(reason: string): string {
  return reason.length > REASON_MAX_LENGTH
    ? `${reason.slice(0, REASON_MAX_LENGTH - 1)}…`
    : reason;
}

const NOT_READY = 'did not become Ready within';
const STOPPED_INSTALLING = 'stopped installing';

/** The server was up and its node was never Ready in the time it had. */
export class NodeNotReady extends Error {
  constructor(nodeName: string, waitedMs: number, detail: string) {
    super(
      `Node ${nodeName} ${NOT_READY} ${Math.round(waitedMs / 1000)}s. ${detail}`,
    );
  }
}

/** The server's install ended in error and Flui will not run it again. */
export class InstallStopped extends Error {
  constructor(serverName: string, check: InstallCheck) {
    super(
      check.run > 1
        ? `${serverName} ${STOPPED_INSTALLING} after ${check.run} attempts: ${check.reason}`
        : `${serverName} ${STOPPED_INSTALLING}: ${check.reason}`,
    );
  }
}

/** Whether what an operation recorded is one of the two errors above. */
export function serverNeverJoined(error: string): boolean {
  return error.includes(NOT_READY) || error.includes(STOPPED_INSTALLING);
}
