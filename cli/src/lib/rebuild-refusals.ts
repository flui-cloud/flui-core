export interface RefusingPlan {
  refusals: string[];
  capacityRefusal?: string;
}

/** Every refusal, less the capacity one when the person passed --force. */
export function blockingRefusals(plan: RefusingPlan, force: boolean): string[] {
  if (!force || !plan.capacityRefusal) return plan.refusals;
  return plan.refusals.filter((r) => r !== plan.capacityRefusal);
}
