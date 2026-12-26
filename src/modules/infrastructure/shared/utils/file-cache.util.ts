const METRIC = 'container_memory_total_active_file_bytes{';
const BYTES_PER_MI = 1024 * 1024;

export interface FileCache {
  /** Mi of files kept in memory on the whole machine. */
  nodeMi: number;
  /** The same by `namespace/name`. */
  podMi: Map<string, number>;
}

/**
 * The files a machine keeps in memory because it read them lately. The kernel
 * drops them when a program asks for the room, yet the memory a node reports
 * as in use counts them. Null when the machine's row is not there.
 */
export function parseFileCache(text: string): FileCache | null {
  let nodeMi: number | null = null;
  const podMi = new Map<string, number>();
  for (const line of text.split('\n')) {
    if (!line.startsWith(METRIC)) continue;
    const end = line.lastIndexOf('}');
    const labels = new Map(
      line
        .slice(METRIC.length, end)
        .split('",')
        .map((part): [string, string] => {
          const [key, value = ''] = part.split('="');
          return [key, value.replace('"', '')];
        }),
    );
    const mi =
      Number(
        line
          .slice(end + 1)
          .trim()
          .split(' ')[0],
      ) / BYTES_PER_MI;
    if (!Number.isFinite(mi)) continue;
    if (labels.get('id') === '/') {
      nodeMi = mi;
      continue;
    }
    // A pod's own row names neither a container nor an image; its containers' rows are already in it.
    const pod = labels.get('pod');
    if (pod && !labels.get('container') && !labels.get('image')) {
      podMi.set(`${labels.get('namespace')}/${pod}`, mi);
    }
  }
  return nodeMi === null ? null : { nodeMi, podMi };
}
