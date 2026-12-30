import type { RefusedAddressDto, SignInCountDto, SignInDto } from './log.dto';

export interface SshLine {
  at: string;
  text: string;
}

const REFUSED = [
  /^(?:Connection (?:closed|reset) by|Disconnected from|Disconnecting) (?:authenticating|invalid) user (?<user>.*) (?<address>[0-9a-fA-F.:]+) port (?<port>\d+)/,
  /^Invalid user (?<user>.*) from (?<address>[0-9a-fA-F.:]+)(?: port (?<port>\d+))?/,
  /^Failed \S+ for (?:invalid user )?(?<user>.*) from (?<address>[0-9a-fA-F.:]+) port (?<port>\d+)/,
];
const ACCEPTED =
  /^Accepted (?<method>\S+) for (?<user>\S+) from (?<address>\S+) port \d+ ssh2(?:: (?<key>\S+))?/;
const SHOWN = 10;
const NAMES_OF_ONE = 3;

export interface SignIns {
  refused: number;
  refusedThenIn: boolean;
  addresses: RefusedAddressDto[];
  names: SignInCountDto[];
  accepted: SignInDto[];
}

const mostOften = (counts: Map<string, number>): SignInCountDto[] =>
  [...counts]
    .map(([name, times]) => ({ name, times }))
    .sort((a, b) => b.times - a.times || a.name.localeCompare(b.name))
    .slice(0, SHOWN);

const add = (counts: Map<string, number>, name: string) =>
  counts.set(name, (counts.get(name) ?? 0) + 1);

/** One connection writes several lines, so it is counted by the port it came from. */
export function signInsOf(lines: readonly SshLine[]): SignIns {
  const refused = new Map<string, { address: string; user: string }>();
  const accepted = new Map<string, SignInDto>();
  for (const { at, text } of lines) {
    const no = REFUSED.map((r) => r.exec(text)?.groups).find(Boolean);
    if (no) {
      const { address, user, port } = no;
      refused.set(`${address}/${port ?? at}`, { address, user });
      continue;
    }
    const yes = ACCEPTED.exec(text)?.groups;
    if (!yes) continue;
    const withCertificate = !!yes.key?.includes('-CERT');
    const { user, address } = yes;
    const key = `${user}/${address}/${withCertificate}`;
    const known = accepted.get(key);
    accepted.set(key, {
      user,
      address,
      withCertificate,
      times: (known?.times ?? 0) + 1,
      lastAt: known && known.lastAt > at ? known.lastAt : at,
    });
  }
  const addresses = new Map<string, number>();
  const names = new Map<string, number>();
  const triedBy = new Map<string, Map<string, number>>();
  for (const { address, user } of refused.values()) {
    add(addresses, address);
    if (!user) continue;
    add(names, user);
    const tried = triedBy.get(address) ?? new Map<string, number>();
    add(tried, user);
    triedBy.set(address, tried);
  }
  const inside = [...accepted.values()];
  return {
    refused: refused.size,
    refusedThenIn: inside.some(
      (s) => !s.withCertificate && addresses.has(s.address),
    ),
    addresses: mostOften(addresses).map(({ name, times }) => ({
      address: name,
      times,
      names: mostOften(triedBy.get(name) ?? new Map())
        .slice(0, NAMES_OF_ONE)
        .map((tried) => tried.name),
    })),
    names: mostOften(names),
    accepted: inside.sort((a, b) => b.lastAt.localeCompare(a.lastAt)),
  };
}
