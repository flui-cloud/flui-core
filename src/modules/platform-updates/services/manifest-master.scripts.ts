import { MANIFEST_DIR } from './manifest-master.read';

export const STAGING_DIR = '/var/lib/rancher/k3s/server/flui-refresh-staging';
export const BACKUP_DIR = '/var/lib/rancher/k3s/server/flui-refresh-backup';
export const LOCK_DIR = '/var/lib/rancher/k3s/server/.flui-refresh.lock';
const DEFAULT_VALUE_DIRS = {
  manifests: MANIFEST_DIR,
  staging: STAGING_DIR,
  lock: LOCK_DIR,
};
const DEFAULT_RESTORE_DIRS = {
  manifests: MANIFEST_DIR,
  backups: BACKUP_DIR,
  lock: LOCK_DIR,
};

/** Puts back the files a plan replaced and removes the ones it added. */
export function restoreScript(
  planId: string,
  names: string[],
  dirs = DEFAULT_RESTORE_DIRS,
): string {
  return [
    'set -e',
    `mkdir ${dirs.lock} 2>/dev/null || { echo "LOCKED"; exit 0; }`,
    `trap 'rmdir ${dirs.lock} 2>/dev/null || true' EXIT`,
    `BACK=${dirs.backups}/${planId}`,
    `for name in ${names.join(' ')}; do`,
    `  target=${dirs.manifests}/$name`,
    '  if [ -e "$BACK/$name" ]; then',
    '    cp "$BACK/$name" "$target"; echo "RESTORED $name"',
    '  else',
    '    rm -f "$target"; echo "REMOVED $name"',
    '  fi',
    'done',
  ].join('\n');
}

/**
 * Takes files out of the directory K3s applies, keeping a copy of each. Every
 * digest is checked before the first one goes.
 */
export function removeScript(
  planId: string,
  files: Array<{ name: string; sha: string }>,
  dirs = DEFAULT_RESTORE_DIRS,
): string {
  const each = files.map((f) => `${f.name}:${f.sha}`).join(' ');
  return [
    'set -e',
    `mkdir ${dirs.lock} 2>/dev/null || { echo "LOCKED"; exit 0; }`,
    `trap 'rmdir ${dirs.lock} 2>/dev/null || true' EXIT`,
    `BACK=${dirs.backups}/${planId}`,
    'mkdir -p "$BACK"',
    `for pair in ${each}; do`,
    `  target=${dirs.manifests}/\${pair%%:*}`,
    '  [ -e "$target" ] || continue',
    '  actual=$(sha256sum "$target" | cut -d" " -f1)',
    '  [ "$actual" = "${pair#*:}" ] || { echo "CONFLICT ${pair%%:*} changed"; exit 0; }',
    'done',
    `for pair in ${each}; do`,
    '  name=${pair%%:*}',
    `  target=${dirs.manifests}/$name`,
    '  [ -e "$target" ] && cp "$target" "$BACK/$name"',
    '  rm -f "$target"; echo "REMOVED $name"',
    'done',
  ].join('\n');
}

/**
 * Rewrites `  KEY: "value"` lines of one manifest from files named after each
 * key, on a staged copy beside the directory K3s watches, then moves it in.
 */
export function replaceValuesScript(
  file: string,
  keys: string[],
  dirs = DEFAULT_VALUE_DIRS,
): string {
  return [
    'set -e',
    `mkdir ${dirs.lock} 2>/dev/null || { echo "LOCKED"; exit 0; }`,
    `trap 'rmdir ${dirs.lock} 2>/dev/null || true' EXIT`,
    `F=${dirs.manifests}/${file}`,
    '[ -f "$F" ] || { echo "NOFILE"; exit 0; }',
    `STAGE=${dirs.staging}/values-$$`,
    'mkdir -p "$STAGE"; trap \'rm -rf "$STAGE"; rmdir ' +
      dirs.lock +
      " 2>/dev/null || true' EXIT",
    `cp "$F" "$STAGE/${file}"`,
    `for k in ${keys.join(' ')}; do`,
    `  grep -q "^  $k: " "$STAGE/${file}" || { echo "MISSING $k"; exit 0; }`,
    '  v=$(cat "/flui/$k")',
    String.raw`  awk -v k="$k" -v v="$v" '{ if (index($0, "  " k ": ") == 1) print "  " k ": \"" v "\""; else print }' "$STAGE/${file}" > "$STAGE/next"`,
    `  mv "$STAGE/next" "$STAGE/${file}"`,
    '  echo "REPLACED $k"',
    'done',
    `mv "$STAGE/${file}" "$F"`,
  ].join('\n');
}
