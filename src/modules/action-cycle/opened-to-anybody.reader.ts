import type { DataSource } from 'typeorm';
import {
  asksToOpen,
  inWords,
  sharedThrough,
} from '../stacks/core/instance-settings.core';
import type { TakenService } from './action-subject-names';
import type { ActionBinding } from './action-cycle.core';
import { UUID } from './copy-target.reader';

export const SETS_PREVIEWS =
  'PUT /projects/:projectId/stacks/:stackId/previews';
export const MAKES_INSTANCE =
  'POST /projects/:projectId/stacks/:stackId/instances';

interface StackRow {
  open: boolean | null;
  shared: Array<{ name: string }> | null;
}

const isOn = (value: unknown): boolean => value != null && value !== false;

const makesThem = (body: unknown): boolean => {
  const { create, recreate } = (body ?? {}) as Record<string, unknown>;
  return isOn(create) || isOn(recreate);
};

/** What a request opens to anybody that its body does not say: only its stack does. */
export async function openedToAnybody(
  db: Pick<DataSource, 'query'>,
  action: string,
  binding: ActionBinding | undefined,
  body: unknown,
): Promise<TakenService[]> {
  const { stackId: id, projectId } = binding ?? {};
  const asks = action === SETS_PREVIEWS ? makesThem(body) : asksToOpen(body);
  if (!asks || ![id, projectId].every((one) => UUID.test(one))) return [];
  const rows: StackRow[] = await db.query(
    `SELECT "instanceDefaults"->>'signIn' = 'false' AS open, "sharedDependencies" AS shared FROM "stacks" WHERE id = $1 AND "projectId" = $2 LIMIT 1`,
    [id, projectId],
  );
  const shared = rows[0]?.shared ?? [];
  if (action === SETS_PREVIEWS) {
    if (!rows[0]?.open) return [];
    return [
      {
        id: `open previews${shared.length ? ' that share nothing' : ''}`,
        label: `instances that anybody who has an address can open, without a sign-in${shared.length ? ', unless they share an application with it' : ''}`,
      },
    ];
  }
  if (!shared.length) return [];
  const { dependencyChoices } = body as { dependencyChoices?: unknown };
  const through = sharedThrough(
    shared,
    Array.isArray(dependencyChoices)
      ? dependencyChoices.filter((c) => !!c && typeof c === 'object')
      : undefined,
  );
  return [
    {
      id: `used by anybody ${JSON.stringify(through)}`,
      label: `${inWords(through)}, which anybody who opens it uses through it`,
    },
  ];
}
