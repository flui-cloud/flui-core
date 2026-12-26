/**
 * How full the memory of a fleet really is.
 *
 * The scheduler counts what apps reserve, and small apps reserve far less than
 * they use: a node can take one more app on paper with no memory left to give
 * it. This reads what is in use, and only where a group asked for it.
 */

/** Readings in a row, one a minute, before a full fleet is believed. */
export const PRESSURE_READINGS = 3;

/**
 * How far below the threshold the machines that stay must be once a node has
 * gone. Without the gap a fleet at its threshold gives a node back and buys it
 * again.
 */
export const RETURN_GAP_POINTS = 15;

/** Apps started again elsewhere in one pass; the next pass reads the result. */
export const MOVES_PER_PASS = 3;

/** An app just started is left alone: moving it again would undo the last pass. */
export const SETTLED_MINUTES = 10;

export interface NodeMemory {
  name: string;
  usedMi: number;
  allocatableMi: number;
}

export interface MovableApp {
  namespace: string;
  /** The deployment behind the app. */
  workload: string;
  app: string;
  usedMi: number;
}

export type MemoryState = 'calm' | 'rising' | 'short' | 'uneven';

export interface MemoryReading {
  state: MemoryState;
  /** The fullest and the emptiest machine that takes work. */
  fullest: NodeMemory;
  emptiest: NodeMemory;
}

export function percentUsed(node: NodeMemory): number {
  if (node.allocatableMi <= 0) return 100;
  return Math.round((node.usedMi / node.allocatableMi) * 100);
}

/**
 * `short` when every machine is past the threshold and has been for the last
 * readings; `uneven` when one is and another has room to take apps from it.
 * The readings are the emptiest machine's, the last one included.
 */
export function memoryState(
  nodes: NodeMemory[],
  threshold: number,
  readings: number[],
): MemoryReading | null {
  if (!nodes.length) return null;
  const byUse = [...nodes].sort((a, b) => percentUsed(b) - percentUsed(a));
  const fullest = byUse[0];
  const emptiest = byUse.at(-1)!;
  const reading = (state: MemoryState) => ({ state, fullest, emptiest });

  if (percentUsed(fullest) < threshold) return reading('calm');
  if (percentUsed(emptiest) < threshold) {
    return reading(
      percentUsed(emptiest) <= threshold - RETURN_GAP_POINTS
        ? 'uneven'
        : 'rising',
    );
  }
  const last = readings.slice(0, PRESSURE_READINGS);
  const held =
    last.length === PRESSURE_READINGS && last.every((r) => r >= threshold);
  return reading(held ? 'short' : 'rising');
}

/**
 * The apps to start again elsewhere: the ones that free the most memory, and no
 * more than the machine receiving them can take below the threshold.
 */
export function appsToMove(
  movable: MovableApp[],
  receiving: NodeMemory,
  threshold: number,
): MovableApp[] {
  let room = (receiving.allocatableMi * threshold) / 100 - receiving.usedMi;
  const chosen: MovableApp[] = [];
  for (const app of [...movable].sort((a, b) => b.usedMi - a.usedMi)) {
    if (chosen.length === MOVES_PER_PASS) break;
    if (app.usedMi > room) continue;
    chosen.push(app);
    room -= app.usedMi;
  }
  return chosen;
}

export interface MemoryAfter {
  fits: boolean;
  /** What the fullest machine left would have in use, in percent. */
  percent: number;
  node: string;
}

/**
 * Whether the memory in use on a node fits on the machines that stay, spread
 * over the emptiest first, which is where the scheduler tends to put it.
 */
export function memoryAfterRemoval(
  staying: NodeMemory[],
  movingMi: number[],
  threshold: number,
): MemoryAfter | null {
  if (!staying.length) return null;
  const left = staying.map((node) => ({ ...node }));
  for (const need of [...movingMi].sort((a, b) => b - a)) {
    const emptiest = left.reduce(
      (best, node) => (percentUsed(node) < percentUsed(best) ? node : best),
      left[0],
    );
    emptiest.usedMi += need;
  }
  const fullest = left.reduce(
    (worst, node) => (percentUsed(node) > percentUsed(worst) ? node : worst),
    left[0],
  );
  const percent = percentUsed(fullest);
  return {
    fits: percent <= threshold - RETURN_GAP_POINTS,
    percent,
    node: fullest.name,
  };
}
