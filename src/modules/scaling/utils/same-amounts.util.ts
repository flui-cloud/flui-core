import { ConflictException } from '@nestjs/common';
import type { UpdateResourcesDto } from '../../applications/dto/app-management.dto';

export const AMOUNTS_CHANGED_CODE = 'PROPOSED_AMOUNTS_CHANGED';

interface Amounts {
  requests?: { cpu?: string | null; memory?: string | null } | null;
  limits?: { cpu?: string | null; memory?: string | null } | null;
}

/** What a person said yes to is what gets written, or nothing is. */
export function assertSameAmounts(
  shown: UpdateResourcesDto,
  proposed: Amounts,
): void {
  const same = (['requests', 'limits'] as const).every((group) =>
    (['cpu', 'memory'] as const).every(
      (name) =>
        (shown[group]?.[name] ?? null) === (proposed[group]?.[name] ?? null),
    ),
  );
  if (same) return;
  throw new ConflictException({
    statusCode: 409,
    code: AMOUNTS_CHANGED_CODE,
    message:
      'What Flui proposes for this application is no longer what was shown. Read the proposal again.',
  });
}
