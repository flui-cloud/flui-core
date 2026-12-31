import chalk from 'chalk';

export interface NetworkSpeed {
  places: { id: string; name: string; provider: string; region: string }[];
  links: { id: string; from: string; to: string }[];
  left: number;
}

export interface NetworkSample {
  link: string;
  at: string;
  ms: number | null;
  spread: number | null;
  sent: number;
  lost: number;
}

export interface LinkRow {
  from: string;
  to: string;
  measuredAt: string | null;
  ms: number | null;
  spread: number | null;
  /** Percent of the last day. */
  lost: number | null;
}

/** The last measure of every link, and what was lost over the day. */
export function linkRows(
  speed: NetworkSpeed,
  history: NetworkSample[],
): LinkRow[] {
  const name = (id: string) =>
    speed.places.find((place) => place.id === id)?.name ?? id;
  return speed.links.map((link) => {
    const samples = history.filter((sample) => sample.link === link.id);
    const last = samples.at(-1);
    const sent = samples.reduce((sum, s) => sum + s.sent, 0);
    const lost = samples.reduce((sum, s) => sum + s.lost, 0);
    return {
      from: name(link.from),
      to: name(link.to),
      measuredAt: last?.at ?? null,
      ms: last?.ms ?? null,
      spread: last?.spread ?? null,
      lost: sent ? Math.round((lost / sent) * 1000) / 10 : null,
    };
  });
}

export function linkLines(rows: LinkRow[]): string[] {
  const names = rows.map((row) => `${row.from} and ${row.to}`);
  const width = Math.max(0, ...names.map((name) => name.length));
  return rows.map((row, i) => {
    const name = names[i].padEnd(width);
    if (!row.measuredAt) return `${name}  ${chalk.dim('not measured yet')}`;
    if (row.ms === null) return `${name}  ${chalk.red('no answer')}`;
    const loss = row.lost ? chalk.yellow(`  ${row.lost}% lost in a day`) : '';
    const time = chalk.bold(`${row.ms.toFixed(1)} ms`);
    return `${name}  ${time}${loss}`;
  });
}
