export interface OperationProgress {
  currentStepIndex: number;
  totalSteps: number;
  metadata?: unknown;
}

/** "Step 2 of 4 · Creating the first server", or "" while nothing is known. */
export function operationStepLine(op: OperationProgress): string {
  const steps =
    (op.metadata as { operationSteps?: Array<{ description?: string }> } | null)
      ?.operationSteps ?? [];
  const total = op.totalSteps || steps.length;
  if (!total) return '';
  const index = Math.min(Math.max(op.currentStepIndex, 0), total - 1);
  const counter = `Step ${index + 1} of ${total}`;
  const name = steps[index]?.description;
  return name ? `${counter} · ${name}` : counter;
}
