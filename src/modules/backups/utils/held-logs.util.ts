type ConfigFile = { path: string; content: string };

const KEEPS_CHANGES = /^[ \t]*log[-_]bin[ \t]*=/m;
const SIZE = 'max[-_]binlog[-_]total[-_]size';
const LIMIT = new RegExp(
  String.raw`^[ \t]*(${SIZE}|binlog[-_]expire[-_]logs[-_]seconds|expire[-_]logs[-_]days)[ \t]*=[ \t]*(?!0[ \t]*$)\S.*$`,
  'gm',
);
const HELD = '# While a backup copies the changes, instead of: ';

/** A server reads its limits again at every start, so what is set while it runs is not enough. */
export function holdLogs(content: string): string {
  return KEEPS_CHANGES.test(content)
    ? content.replace(LIMIT, (line, name) => `${HELD}${line}\n${name} = 0`)
    : content;
}

export function releaseLogs(content: string): string {
  const lines = content.split('\n');
  return lines
    .flatMap((line, i) => {
      if (line.startsWith(HELD)) return [line.slice(HELD.length)];
      return lines[i - 1]?.startsWith(HELD) ? [] : [line];
    })
    .join('\n');
}

export const releasedFiles = <T extends ConfigFile>(
  files: T[] | null | undefined,
): T[] | null | undefined =>
  files?.map((file) => ({ ...file, content: releaseLogs(file.content) }));

/** The files that decide what is kept of the changes, by where they are in the list. */
export function logFiles(
  files: ConfigFile[] | null | undefined,
): Array<ConfigFile & { index: number }> {
  return (files ?? [])
    .map((file, index) => ({ ...file, index }))
    .filter((file) => KEEPS_CHANGES.test(file.content));
}

export function ownLogLimit(
  files: ConfigFile[] | null | undefined,
): string | null {
  const value = new RegExp(
    String.raw`^[ \t]*${SIZE}[ \t]*=[ \t]*(\d+[KMG]?)[ \t]*$`,
    'gim',
  );
  const said = logFiles(files).flatMap((file) => [
    ...releaseLogs(file.content).matchAll(value),
  ]);
  return said.at(-1)?.[1] ?? null;
}
