/** How full the machines that always run may be planned: past it a machine is added for a while. */
export const SEAT_FILL_PERCENT = 80;

export interface SeatInput {
  /** Spaces held now, awake or asleep. */
  occupied: number;
  /** Memory of the machines that always run, in Mi. */
  allocatableMi: number;
  /**
   * What is in use on them, plus what guests' applications use on machines that
   * were added for a while: those go back, and their work comes here.
   */
  usedMi: number;
  /** Memory in use in each space with something running, in Mi. */
  awakeMi: number[];
  /** What a space is counted at least: one just taken has not grown yet. */
  floorMi: number;
}

/**
 * A space asleep holds a seat and no memory, so the same machines take more
 * guests than could all be awake at once.
 */
export function seatsInMemory(input: SeatInput): number {
  const { occupied, allocatableMi, usedMi, awakeMi, floorMi } = input;
  const average = awakeMi.length
    ? awakeMi.reduce((sum, mi) => sum + mi, 0) / awakeMi.length
    : 0;
  const perSpace = Math.max(floorMi, average, 1);
  const free = (allocatableMi * SEAT_FILL_PERCENT) / 100 - usedMi;
  return occupied + Math.max(0, Math.floor(free / perSpace));
}
