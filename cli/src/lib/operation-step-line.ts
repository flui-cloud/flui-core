import { InstallStep } from 'src/modules/infrastructure/operations/helpers/install-step.helper';

export interface OperationProgress {
  currentStepIndex: number;
  totalSteps: number;
  metadata?: unknown;
  /** The installer's own step on the server, while it runs. */
  installStep?: InstallStep | null;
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
  const line = name ? `${counter} · ${name}` : counter;
  const server = op.installStep;
  return server
    ? `${line} — on the server: ${server.index} of ${server.total}, ${server.name}`
    : line;
}
