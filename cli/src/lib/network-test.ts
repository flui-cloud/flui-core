import type { NetworkSpeed } from './network-speed';

export interface SpeedTest {
  id: string;
  link: string;
  endedAt: string | null;
  forth: number | null;
  back: number | null;
  problem: string | null;
}

export interface NamedLink {
  id: string;
  from: string;
  to: string;
}

interface Api {
  get<T>(path: string): Promise<T>;
  post<T>(path: string, body: unknown): Promise<T>;
}

const LOOK_AGAIN_MS = 1_000;
const GIVE_UP_MS = 6 * 60_000;

/** The link between two places, given in either order. */
export function linkNamed(speed: NetworkSpeed, pair: string): NamedLink {
  const names = pair.split(',').map((name) => name.trim());
  const ids = names.map((name) => {
    const place = speed.places.find((p) => p.name === name || p.id === name);
    if (!place) {
      const known = speed.places.map((p) => p.name).join(', ');
      throw new Error(`"${name}" is not one of: ${known}`);
    }
    return place.id;
  });
  const link = speed.links.find(
    (l) => ids.includes(l.from) && ids.includes(l.to),
  );
  if (ids.length !== 2 || !link) {
    throw new Error('Name two of them, as <one>,<other>');
  }
  const nameOf = (id: string) => speed.places.find((p) => p.id === id)!.name;
  return { id: link.id, from: nameOf(link.from), to: nameOf(link.to) };
}

export async function runSpeedTest(
  api: Api,
  of: string,
  link: string,
  lookAgainMs = LOOK_AGAIN_MS,
): Promise<SpeedTest> {
  const path = `/infrastructure/network-speed/tests${of}`;
  const { id } = await api.post<SpeedTest>(path, { link });
  const until = Date.now() + GIVE_UP_MS;
  while (Date.now() < until) {
    await new Promise((again) => setTimeout(again, lookAgainMs));
    const { last } = await api.get<{ last: SpeedTest[] }>(path);
    const mine = last.find((test) => test.id === id);
    if (mine) return mine;
  }
  throw new Error('The test did not end in time');
}

export function testLines(link: NamedLink, test: SpeedTest): string[] {
  const way = (from: string, to: string, speed: number | null) =>
    speed === null ? [] : [`${from} to ${to}  ${megabits(speed)}`];
  return [
    ...way(link.from, link.to, test.forth),
    ...way(link.to, link.from, test.back),
    ...(test.problem ? [test.problem] : []),
  ];
}

function megabits(speed: number): string {
  if (speed >= 1000) return `${Number((speed / 1000).toFixed(1))} Gbit/s`;
  return `${speed < 10 ? speed.toFixed(1) : Math.round(speed)} Mbit/s`;
}
