export interface InfrastructureAlert {
  status: 'firing' | 'resolved' | string;
  alertname: string;
  severity: string | null;
  summary: string;
  node_instance: string | null;
  starts_at: string;
  ends_at: string | null;
}

export const when = (iso?: string | null): string => {
  if (!iso) return '-';
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? '-'
    : `${d.toISOString().slice(0, 10)} ${d.toISOString().slice(11, 16)}`;
};

const cut = (s: string, n: number): string =>
  s.length > n ? `${s.slice(0, n - 1)}…` : s;

/** The rows of `flui alerts history`, newest first as the API returns them. */
export function historyRows(alerts: InfrastructureAlert[]): string[][] {
  return alerts.map((a) => [
    when(a.starts_at),
    a.status === 'firing' ? 'firing' : `resolved ${when(a.ends_at)}`,
    a.severity ?? '-',
    a.alertname,
    a.node_instance ?? '-',
    cut(a.summary ?? '', 60),
  ]);
}

export const HISTORY_HEADER = [
  'STARTED (UTC)',
  'STATUS',
  'SEVERITY',
  'ALERT',
  'NODE',
  'SUMMARY',
];

/** Columns padded to the widest cell, two spaces apart. */
export function tableOf(header: string[], rows: string[][]): string {
  const all = [header, ...rows];
  const widths = header.map((_, i) =>
    Math.max(...all.map((r) => (r[i] ?? '').length)),
  );
  return all
    .map((r) =>
      r
        .map((c, i) => (i === r.length - 1 ? c : (c ?? '').padEnd(widths[i])))
        .join('  '),
    )
    .join('\n');
}
