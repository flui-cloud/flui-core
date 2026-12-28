import type { OutcomeAnswer } from '../action-cycle/commands/command-outcome.core';
import type { ImportRepositoriesResponseDto } from './dto/github-oauth.dto';

const repositories = (n: number): string =>
  `${n} ${n === 1 ? 'repository' : 'repositories'}`;

export function repositoriesImported(result: unknown): OutcomeAnswer {
  const answer = (result ?? {}) as Partial<ImportRepositoriesResponseDto>;
  const { imported = 0, skipped = 0, failed = 0, errors = [] } = answer;
  const already = skipped > 0 ? ` ${skipped} already connected.` : '';
  if (failed > 0) {
    return {
      state: 'failed',
      reason: imported + skipped > 0 ? 'partly_done' : 'failed',
      says: `${repositories(failed)} could not be connected, ${imported} connected.${already} ${errors.join('; ')}`.trim(),
    };
  }
  return {
    state: 'succeeded',
    says: `${repositories(imported)} connected.${already}`,
  };
}
