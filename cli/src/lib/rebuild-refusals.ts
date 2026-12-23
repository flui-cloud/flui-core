export interface RefusingPlan {
  refusals: string[];
  capacityRefusal?: string;
}

/** Every refusal, less the capacity one when the person passed --force. */
export function blockingRefusals(plan: RefusingPlan, force: boolean): string[] {
  if (!force || !plan.capacityRefusal) return plan.refusals;
  return plan.refusals.filter((r) => r !== plan.capacityRefusal);
}

/** Set by `flui env rebuild` for the steps it runs, which then leave the advice to it. */
export const GUIDED_REBUILD_VAR = 'FLUI_GUIDED_REBUILD';

/** How `cluster rebuild-control` ends when room is the only reason it refused. */
export const ROOM_ONLY_EXIT = 3;

export function refusedForRoomOnly(
  plan: RefusingPlan,
  blocking: string[],
): boolean {
  return (
    !!plan.capacityRefusal &&
    blocking.length === 1 &&
    blocking[0] === plan.capacityRefusal
  );
}
