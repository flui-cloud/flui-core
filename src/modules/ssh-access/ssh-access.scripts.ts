import { SSH_FROM_CONTROL_COMMENT } from '../providers/core/firewall/nftables-ruleset';

export const SSH_POLICY_FILE = '/etc/ssh/sshd_config.d/00-flui.conf';
export const SSH_REVERT_UNIT = 'flui-ssh-revert';
export const SSH_REVERTED_FLAG = '/run/flui-ssh-reverted';
/** How long a server keeps the change before putting its previous setting back, unless Flui logs in again and confirms. */
export const SSH_REVERT_AFTER_SECONDS = 180;
/** How far back the read looks in the server's SSH log for a personal key logging in. */
export const SSH_LOGIN_LOOKBACK_DAYS = 7;

export const SSH_MARK = {
  notRoot: 'FLUI_SSH_NOT_ROOT',
  readStart: 'FLUI_SSH_READ',
  readEnd: 'FLUI_SSH_READ_END',
  done: 'FLUI_SSH_DONE',
  applied: 'FLUI_SSH_APPLIED',
  unchanged: 'FLUI_SSH_UNCHANGED',
  invalid: 'FLUI_SSH_INVALID',
  notEffective: 'FLUI_SSH_NOT_EFFECTIVE',
  noDropIns: 'FLUI_SSH_NO_DROPINS',
  noTimer: 'FLUI_SSH_NO_TIMER',
  confirmed: 'FLUI_SSH_CONFIRMED',
  reverted: 'FLUI_SSH_REVERTED',
  noUser: 'FLUI_SSH_NO_USER',
  keysElsewhere: 'FLUI_SSH_KEYS_ELSEWHERE',
} as const;

const ESCAPED_QUOTE = String.raw`'\''`;
const quote = (value: string) => `'${value.replaceAll("'", ESCAPED_QUOTE)}'`;

const PREAMBLE = `if [ "$(id -u)" -ne 0 ]; then echo ${SSH_MARK.notRoot}; exit 0; fi
sshd_bin=$(command -v sshd || echo /usr/sbin/sshd)
effective() { "$sshd_bin" -T 2>/dev/null | awk -v k="$1" 'tolower($1)==k{print tolower($2); exit}'; }
password_login() {
  pw=$(effective passwordauthentication)
  kbd=$(effective kbdinteractiveauthentication)
  pam=$(effective usepam)
  if [ -z "$pw" ]; then echo unknown
  elif [ "$pw" = yes ] || { [ "$kbd" = yes ] && [ "$pam" = yes ]; }; then echo on
  else echo off; fi
}
reload_ssh() {
  systemctl reload ssh 2>/dev/null || systemctl reload sshd 2>/dev/null ||
    { [ -f /run/sshd.pid ] && kill -HUP "$(cat /run/sshd.pid)"; }
}
reads_dropins() {
  grep -qiE '^[[:space:]]*Include[[:space:]]+(/etc/ssh/)?sshd_config\\.d/' /etc/ssh/sshd_config 2>/dev/null
}`;

const keyFiles = (user: string) => `user=${quote(user)}
home=$(getent passwd "$user" | cut -d: -f6)
key_files() {
  files=$("$sshd_bin" -T 2>/dev/null | awk 'tolower($1)=="authorizedkeysfile"{for(i=2;i<=NF;i++)print $i}')
  [ -n "$files" ] || files=".ssh/authorized_keys .ssh/authorized_keys2"
  for f in $files; do
    [ "$f" = none ] && continue
    f=$(printf '%s' "$f" | sed -e "s#%h#$home#g" -e "s#%u#$user#g" -e 's#%%#%#g')
    case "$f" in /*) ;; *) f="$home/$f" ;; esac
    printf '%s\\n' "$f"
  done
}`;

/**
 * What the server's SSH accepts now, as sshd itself resolves it, the keys the
 * login account would accept, and when each logged in lately by the server's
 * own log. Flui's certificates are left out of the logins. Reads only.
 */
export function sshReadScript(user: string): string {
  return `#!/bin/sh
${PREAMBLE}
${keyFiles(user)}
echo ${SSH_MARK.readStart}
echo "password $(password_login)"
echo "root $(effective permitrootlogin)"
[ -f ${SSH_POLICY_FILE} ] && echo "policy present"
reads_dropins && echo "dropins read"
if [ -n "$home" ]; then
  key_files | while read -r f; do
    [ -f "$f" ] && grep -vE '^[[:space:]]*(#|$)' "$f" | sed 's/^/key /'
  done
fi
if [ -n "$home" ] && command -v journalctl >/dev/null 2>&1; then
  journalctl --since -${SSH_LOGIN_LOOKBACK_DAYS}d --no-pager -q -o short-unix -t sshd -t sshd-session 2>/dev/null |
    grep -F 'Accepted publickey for ' |
    awk -v u="$user" 'index($0, "Accepted publickey for " u " from ") && !index($0, "-CERT ") {
      for (i = NF; i > 0; i--) if ($i ~ /^SHA256:/) { last[$i] = int($1); break }
    } END { for (f in last) print "login " last[f] " " f }'
fi
command -v nft >/dev/null 2>&1 && nft list chain inet flui input 2>/dev/null | grep -qF ${quote(SSH_FROM_CONTROL_COMMENT)} && echo "ssh through-control"
echo ${SSH_MARK.readEnd}
`;
}

/**
 * Adds one public key for the login account, once. The key travels base64
 * encoded so no character in its comment reaches the shell.
 */
export function sshAddKeyScript(
  user: string,
  keyLine: string,
  match: string,
): string {
  const encoded = Buffer.from(keyLine, 'utf8').toString('base64');
  return `#!/bin/sh
${PREAMBLE}
${keyFiles(user)}
[ -n "$home" ] || { echo ${SSH_MARK.noUser}; exit 0; }
group=$(id -gn "$user")
f=$(key_files | head -n 1)
dir=$(dirname "$f")
case "$f" in
  "$home"/*)
    mkdir -p "$dir" && chmod 700 "$dir" && chown "$user:$group" "$dir" ;;
  *)
    [ -d "$dir" ] || { echo ${SSH_MARK.keysElsewhere}; exit 0; } ;;
esac
[ -f "$f" ] || { touch "$f" && chmod 600 "$f" && chown "$user:$group" "$f"; }
if grep -qF ${quote(match)} "$f"; then
  echo ${SSH_MARK.unchanged}
else
  if [ -s "$f" ] && [ -n "$(tail -c1 "$f")" ]; then echo >> "$f"; fi
  printf '%s' ${quote(encoded)} | base64 -d >> "$f"
  echo >> "$f"
  echo ${SSH_MARK.applied}
fi
echo ${SSH_MARK.done}
`;
}

const RESTORE = `if [ -f ${SSH_POLICY_FILE}.flui-previous ]; then mv ${SSH_POLICY_FILE}.flui-previous ${SSH_POLICY_FILE}; else rm -f ${SSH_POLICY_FILE}; fi`;

/**
 * Turns password login off with a drop-in read before the server's own files,
 * so a provider's `PasswordAuthentication yes` loses to it. Checked with
 * `sshd -t` before the reload; after it, the server puts its previous setting
 * back on its own unless Flui logs in again and confirms.
 */
export function sshPasswordOffScript(): string {
  const revert = `${RESTORE}; touch ${SSH_REVERTED_FLAG}; systemctl reload ssh 2>/dev/null || systemctl reload sshd`;
  return `#!/bin/sh
${PREAMBLE}
policy=${SSH_POLICY_FILE}
reads_dropins || { echo ${SSH_MARK.noDropIns}; exit 0; }
if [ -f "$policy" ] && [ "$(password_login)" = off ]; then
  echo ${SSH_MARK.unchanged}; echo ${SSH_MARK.done}; exit 0
fi
root=$(effective permitrootlogin)
grep -q '^PermitRootLogin prohibit-password' "$policy" 2>/dev/null && root=yes
rm -f ${SSH_REVERTED_FLAG}
systemctl stop ${SSH_REVERT_UNIT}.timer ${SSH_REVERT_UNIT}.service 2>/dev/null
systemctl reset-failed ${SSH_REVERT_UNIT}.timer ${SSH_REVERT_UNIT}.service 2>/dev/null
rm -f "$policy.flui-previous"
[ -f "$policy" ] && cp -p "$policy" "$policy.flui-previous"
{
  echo "# Written by Flui at the owner's request: SSH accepts keys and Flui's certificates, no passwords."
  echo "# Removing this file puts the server's own setting back."
  echo "PasswordAuthentication no"
  echo "KbdInteractiveAuthentication no"
  if [ "$root" = yes ]; then echo "PermitRootLogin prohibit-password"; fi
} > "$policy.new" && chmod 644 "$policy.new" && mv "$policy.new" "$policy"
restore() { ${RESTORE}; }
if ! check=$("$sshd_bin" -t 2>&1); then
  restore
  echo "${SSH_MARK.invalid} $(printf '%s' "$check" | head -c 300 | tr '\\n' ' ')"
  exit 0
fi
if ! systemd-run --quiet --unit=${SSH_REVERT_UNIT} --on-active=${SSH_REVERT_AFTER_SECONDS} --timer-property=AccuracySec=1s /bin/sh -c ${quote(revert)}; then
  restore
  echo ${SSH_MARK.noTimer}
  exit 0
fi
reload_ssh
if [ "$(password_login)" != off ]; then
  systemctl stop ${SSH_REVERT_UNIT}.timer 2>/dev/null
  restore
  reload_ssh
  echo ${SSH_MARK.notEffective}
  exit 0
fi
echo ${SSH_MARK.applied}
echo ${SSH_MARK.done}
`;
}

/** Run over a new connection: that it got in at all is the proof the change kept Flui's way in. */
export function sshConfirmScript(): string {
  return `#!/bin/sh
if [ "$(id -u)" -ne 0 ]; then echo ${SSH_MARK.notRoot}; exit 0; fi
systemctl stop ${SSH_REVERT_UNIT}.timer 2>/dev/null
systemctl reset-failed ${SSH_REVERT_UNIT}.timer ${SSH_REVERT_UNIT}.service 2>/dev/null
if [ -f ${SSH_REVERTED_FLAG} ]; then echo ${SSH_MARK.reverted}; exit 0; fi
rm -f ${SSH_POLICY_FILE}.flui-previous
echo ${SSH_MARK.confirmed}
`;
}

/** Removes Flui's drop-in, so the server's own setting applies again. */
export function sshPasswordRestoreScript(): string {
  return `#!/bin/sh
${PREAMBLE}
policy=${SSH_POLICY_FILE}
if [ ! -f "$policy" ]; then echo ${SSH_MARK.unchanged}; echo ${SSH_MARK.done}; exit 0; fi
mv "$policy" "$policy.flui-removed"
if ! check=$("$sshd_bin" -t 2>&1); then
  mv "$policy.flui-removed" "$policy"
  echo "${SSH_MARK.invalid} $(printf '%s' "$check" | head -c 300 | tr '\\n' ' ')"
  exit 0
fi
rm -f "$policy.flui-removed" "$policy.flui-previous"
reload_ssh
echo ${SSH_MARK.applied}
echo ${SSH_MARK.done}
`;
}
