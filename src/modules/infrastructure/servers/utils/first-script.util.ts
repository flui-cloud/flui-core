import { gzipSync } from 'node:zlib';
import {
  BOOT_SCRIPT,
  RERUN_UNIT,
  startInstall,
} from '../../clusters/utils/node-install.util';

export const FIRST_SCRIPT_STARTED = 'first-script-started';
export const FIRST_SCRIPT_COMMAND = 'sudo bash';
const MARK = '/var/lib/flui/first-script';

/**
 * What FIRST_SCRIPT_COMMAND reads. It leaves the script where a cloud would
 * have left it and starts it as a cloud would, so whoever follows the install
 * finds nothing different. Sent twice, even at once, it starts once. The
 * braces keep a text that arrived half from running.
 */
export function firstScriptInput(script: string): string {
  const packed = gzipSync(script).toString('base64');
  return [
    '{',
    'set -e',
    'umask 077',
    'cloud-init status --wait >/dev/null 2>&1 || true',
    `mkdir -p "$(dirname ${BOOT_SCRIPT})" "$(dirname ${MARK})"`,
    `exec 9> ${MARK}.lock`,
    'flock 9',
    `if [ ! -e ${MARK} ] && ! systemctl is-active --quiet ${RERUN_UNIT}; then`,
    `  echo '${packed}' | base64 -d | gunzip > ${BOOT_SCRIPT}.new`,
    `  chmod 700 ${BOOT_SCRIPT}.new`,
    `  mv ${BOOT_SCRIPT}.new ${BOOT_SCRIPT}`,
    `  ${startInstall()}`,
    'fi',
    `touch ${MARK}`,
    `echo ${FIRST_SCRIPT_STARTED}`,
    'exit 0',
    '} < /dev/null',
    '',
  ].join('\n');
}
