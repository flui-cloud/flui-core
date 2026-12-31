import { currencyOf, money } from '../../clusters/costs/provider-billing';
import {
  LadderInput,
  LadderResult,
  NODE_RESERVE,
  ShapeFact,
  monthlyFrom,
  x86FirstWhereUnknown,
} from './engine.core';
import { checkFit } from './fit.core';
import { FleetRoom } from './room.core';

export interface WhatIfAsk {
  cpuMillicores: number;
  memoryMi: number;
  replicas: number;
}

export const WHAT_IF_VERDICTS = [
  'fits',
  'buys',
  'proposes',
  'nothing-hosts',
  'unknown',
] as const;
export type WhatIfVerdict = (typeof WHAT_IF_VERDICTS)[number];

export interface MachineRoom {
  shape: string | null;
  cpuMillicores: number;
  memoryMi: number;
}

export interface WhatIfGroup {
  id: string;
  provision: 'automatic' | 'manual';
  input: LadderInput;
  ladder: LadderResult;
}

export interface WhatIfAnswer {
  currency: string;
  verdict: WhatIfVerdict;
  sentence: string;
  node: string | null;
  groupId: string | null;
  provision: 'automatic' | 'manual' | null;
  shape: string | null;
  region: string | null;
  monthlyEur: number | null;
  why: string | null;
  largest: MachineRoom | null;
}

export function placeOnFleet(ask: WhatIfAsk, room: FleetRoom): string | null {
  const open = room.nodes
    .filter((node) => node.takesWork)
    .map((node) => ({ name: node.name, ...node.free }));
  const replicas = Math.max(1, ask.replicas);
  const fit = checkFit(
    Array.from({ length: replicas }, (_, index) => ({
      name: `replica-${index + 1}`,
      cpuMillicores: ask.cpuMillicores,
      memoryMi: ask.memoryMi,
    })),
    open,
  );
  if (!fit.fits) return null;
  const home = [...open]
    .sort((a, b) => b.memoryMi - a.memoryMi)
    .find(
      (node) =>
        node.cpuMillicores >= ask.cpuMillicores &&
        node.memoryMi >= ask.memoryMi,
    );
  return home?.name ?? null;
}

/**
 * The biggest single replica a machine this group may buy could hold, the
 * system reserve set aside. Availability is not weighed: a machine sold out
 * today is still one the group can buy tomorrow, and the money ceiling is.
 */
export function largestBuyable(
  input: LadderInput,
  withinCap = true,
): MachineRoom | null {
  const cap = withinCap ? input.group.maxMonthlyCost : null;
  const committed = input.fleet.committedMonthlyEur;
  const rooms: { fact: ShapeFact; room: MachineRoom }[] = [];
  for (const name of input.group.shapes) {
    const fact = input.shapes.shapes.find((entry) => entry.shape === name);
    if (!fact || fact.deprecated) continue;
    if (
      input.architecture &&
      fact.architecture &&
      fact.architecture !== input.architecture
    ) {
      continue;
    }
    const reserve = input.reserve ?? NODE_RESERVE;
    const affordable =
      cap === null ||
      fact.prices.length === 0 ||
      fact.prices.some((price) => {
        const monthly = price.monthlyEur ?? monthlyFrom(price.hourlyEur);
        return monthly === null || committed + monthly <= cap;
      });
    if (!affordable) continue;
    const room: MachineRoom = {
      shape: name,
      cpuMillicores: Math.max(0, fact.cores * 1000 - reserve.cpuMillicores),
      memoryMi: Math.max(0, fact.memoryMi - reserve.memoryMi),
    };
    rooms.push({ fact, room });
  }
  return x86FirstWhereUnknown(input, rooms).reduce<MachineRoom | null>(
    (best, { room }) => (!best || room.memoryMi > best.memoryMi ? room : best),
    null,
  );
}

export function largestNode(room: FleetRoom): MachineRoom | null {
  return room.nodes.reduce<MachineRoom | null>((best, node) => {
    const candidate: MachineRoom = {
      shape: null,
      cpuMillicores: Math.max(
        0,
        node.allocatable.cpuMillicores - NODE_RESERVE.cpuMillicores,
      ),
      memoryMi: Math.max(0, node.allocatable.memoryMi - NODE_RESERVE.memoryMi),
    };
    return !best || candidate.memoryMi > best.memoryMi ? candidate : best;
  }, null);
}

function biggest(
  a: MachineRoom | null,
  b: MachineRoom | null,
): MachineRoom | null {
  if (!a) return b;
  if (!b) return a;
  return b.memoryMi > a.memoryMi ? b : a;
}

function holds(machine: MachineRoom | null, ask: WhatIfAsk): boolean {
  return (
    !!machine &&
    machine.cpuMillicores >= ask.cpuMillicores &&
    machine.memoryMi >= ask.memoryMi
  );
}

function monthlyOfRung(group: WhatIfGroup): number | null {
  const chosen = group.ladder.chosen;
  if (!chosen?.shape) return null;
  const fact = group.input.shapes.shapes.find(
    (entry) => entry.shape === chosen.shape,
  );
  const price = fact?.prices.find((entry) => entry.region === chosen.region);
  return price?.monthlyEur ?? monthlyFrom(chosen.hourlyEur);
}

function priced(monthly: number | null, provider: string): string {
  return monthly === null
    ? ''
    : ` (${money(monthly, currencyOf(provider))} a month)`;
}

export function answerWhatIf(
  ask: WhatIfAsk,
  room: FleetRoom | null,
  groups: WhatIfGroup[],
): WhatIfAnswer {
  const base: WhatIfAnswer = {
    currency: currencyOf(groups[0]?.input.group.provider),
    verdict: 'unknown',
    sentence: 'The cluster could not be asked how much room it has.',
    node: null,
    groupId: null,
    provision: null,
    shape: null,
    region: null,
    monthlyEur: null,
    why: null,
    largest: null,
  };
  if (!room) return base;

  const largest = groups.reduce<MachineRoom | null>(
    (best, group) => biggest(best, largestBuyable(group.input)),
    largestNode(room),
  );
  const many = ask.replicas > 1;

  const node = placeOnFleet(ask, room);
  if (node) {
    return {
      ...base,
      verdict: 'fits',
      node,
      largest,
      sentence: many
        ? `All ${ask.replicas} replicas fit on the nodes already there: no node is added.`
        : `Fits on ${node}: no node is added.`,
    };
  }

  const miss = many
    ? `The ${ask.replicas} replicas do not all fit on the nodes already there`
    : 'It does not fit on the nodes already there';

  const winner = groups.find((group) => group.ladder.chosen);
  if (winner?.ladder.chosen) {
    const { shape, region } = winner.ladder.chosen;
    const monthly = monthlyOfRung(winner);
    const automatic = winner.provision === 'automatic';
    return {
      ...base,
      verdict: automatic ? 'buys' : 'proposes',
      groupId: winner.id,
      provision: winner.provision,
      shape,
      region,
      monthlyEur: monthly,
      largest,
      sentence: automatic
        ? `${miss}: Flui would add a ${shape} in ${region}${priced(monthly, winner.input.group.provider)}.`
        : `${miss}. The group is manual: it would propose a ${shape} in ${region}${priced(monthly, winner.input.group.provider)} and add nothing until a person does.`,
    };
  }

  const first = groups[0];
  if (!first) {
    return {
      ...base,
      verdict: 'nothing-hosts',
      largest,
      sentence: `${miss}, and this cluster has no scaling group to add one: it would wait for room.`,
    };
  }

  return {
    ...base,
    verdict: 'nothing-hosts',
    groupId: first.id,
    provision: first.provision,
    largest,
    why: first.ladder.asks,
    sentence: nothingHostsSentence(miss, first.input, ask),
  };
}

function nothingHostsSentence(
  miss: string,
  input: LadderInput,
  ask: WhatIfAsk,
): string {
  if (holds(largestBuyable(input), ask)) {
    return `${miss}, and no machine the group may add that could take it can be had right now: it would wait for room.`;
  }
  if (holds(largestBuyable(input, false), ask)) {
    return `${miss}, and a machine that could take it would pass the group's spending ceiling of ${money(input.group.maxMonthlyCost, currencyOf(input.group.provider))} a month: it would wait until the spending ceiling is raised.`;
  }
  return `${miss}, and it is bigger than any machine the group may add: it would wait for room.`;
}
