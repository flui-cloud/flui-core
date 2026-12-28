import type { OutcomeAnswer } from '../../action-cycle/commands/command-outcome.core';
import {
  StackImportAction,
  type StackImportResponseDto,
} from '../dto/stack-manifest.dto';

/** An import goes on after one of its components failed, and answers all the same. */
export function importEnded(result: unknown): OutcomeAnswer {
  const { ok, components = [] } = (result ??
    {}) as Partial<StackImportResponseDto>;
  if (ok) {
    return {
      state: 'succeeded',
      says: 'Every application of the file is there or was started.',
    };
  }
  const missing = components
    .filter(({ action }) => action === StackImportAction.FAILED)
    .map(({ name, message }) => `${name}: ${message?.trim() || 'it failed.'}`);
  return {
    state: 'failed',
    reason: 'incomplete',
    says:
      missing.join(' ') ||
      'Not every application of the file could be created.',
  };
}
