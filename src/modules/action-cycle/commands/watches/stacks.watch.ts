import type { DataSource } from 'typeorm';
import { isUuid } from '../command.core';
import type { Observation } from '../command-observer.service';
import type { OutcomeQuestion } from '../outcome-probe';

interface InstanceRow {
  id: string;
  code: string;
  state: string;
  left: number;
  error: string | null;
}

interface CopyRow {
  state: string | null;
  error: string | null;
  gone: boolean;
}

const INSTANCES = `
  SELECT i.id, i.code, i.state, jsonb_array_length(i.remains) AS "left",
         (SELECT o."errorMessage" FROM infrastructure_operations o
           WHERE o."resourceId"::text = i.id::text
             AND o."resourceType" = 'stack_instance'
           ORDER BY o."createdAt" DESC LIMIT 1) AS error
    FROM stack_instances i WHERE i.id = ANY($1::uuid[])`;

const COPY = `
  SELECT s.cloning->>'state' AS state, s.cloning->>'error' AS error,
         s."deletedAt" IS NOT NULL AS gone
    FROM stacks s WHERE s.id = $1`;

const PREPARED = new Set(['requested', 'preparing']);

const lost = (says: string): Observation => ({
  state: 'uncertain',
  reason: 'answer_lost',
  says,
});

const failed = (
  reason: string,
  says: string,
  observed?: Record<string, unknown>,
): Observation => ({ state: 'failed', reason, says, observed });

/** A new end starts nothing: it is saved whatever the instance is doing. */
function onlyItsEnd(body: unknown): boolean {
  const { expiresAt, versions } = (body ?? {}) as Record<string, unknown>;
  return !!expiresAt && !versions;
}

/** One temporary instance, until it runs. */
export async function watchInstanceReady(
  db: DataSource,
  { args, result }: OutcomeQuestion,
): Promise<Observation> {
  const answer = (result ?? {}) as { id?: unknown; state?: unknown };
  const id = args?.params.instanceId ?? answer.id;
  if (!isUuid(id)) {
    return lost(
      'It was sent, but Flui no longer knows which temporary instance it was for.',
    );
  }
  const [row]: InstanceRow[] = await db.query(INSTANCES, [[id]]);
  if (!row) {
    return failed('gone', 'The temporary instance is no longer there.');
  }
  const { state } = row;
  const observed = { instanceId: id, instanceState: state };
  if (state !== 'removed' && onlyItsEnd(args?.body)) {
    return { state: 'succeeded', observed, says: 'Its new end is saved.' };
  }
  if (PREPARED.has(state)) {
    return { state: 'waiting', observed, says: 'It is being prepared.' };
  }
  if (state === 'ready') {
    return { state: 'succeeded', observed, says: 'It is ready.' };
  }
  if (state === 'asleep') {
    return answer.state === 'asleep'
      ? { state: 'succeeded', observed, says: 'Saved. It is still asleep.' }
      : failed('asleep', 'It is asleep: it could not be woken.', observed);
  }
  if (state === 'needs_check') {
    return failed(
      'needs_check',
      row.error?.trim() || 'It stopped, and somebody has to check its data.',
      observed,
    );
  }
  return state === 'failed'
    ? failed(
        'failed',
        row.error?.trim() || 'It could not be prepared.',
        observed,
      )
    : failed('removed', 'It was removed before it was ready.', observed);
}

/** The temporary instances asked to go, until nothing of them is left. */
export async function watchInstancesGone(
  db: DataSource,
  { args }: OutcomeQuestion,
): Promise<Observation> {
  const ids = asked(args?.params.instanceId, args?.body);
  if (!ids.length) return { state: 'succeeded', says: 'Done.' };
  const rows: InstanceRow[] = await db.query(INSTANCES, [ids]);
  const staying = rows.filter(({ state }) => state !== 'removed');
  const observed = {
    instances: rows.map(({ id, state }) => ({ id, state })),
  };
  if (!staying.length) {
    return { state: 'succeeded', observed, says: 'Nothing of it is left.' };
  }
  const stuck = staying.filter(({ state }) =>
    ['removal_blocked', 'abandoned'].includes(state),
  );
  if (stuck.length === staying.length) {
    return failed(
      'not_removed',
      stuck
        .map(({ code, left }) => `${code}: ${left} of its parts did not go.`)
        .join(' '),
      observed,
    );
  }
  return {
    state: 'waiting',
    observed,
    says:
      ids.length === 1
        ? 'It is being removed.'
        : `${ids.length - staying.length} of ${ids.length} removed.`,
  };
}

function asked(instanceId: string | undefined, body: unknown): string[] {
  if (instanceId) return [instanceId].filter(isUuid);
  const { removeInstances } = (body ?? {}) as { removeInstances?: unknown };
  return Array.isArray(removeInstances) ? removeInstances.filter(isUuid) : [];
}

/** A permanent copy, until it runs. The stack it is made of is in the answer: the route may name the original. */
export async function watchCopyMade(
  db: DataSource,
  { result }: OutcomeQuestion,
): Promise<Observation> {
  const { stackId } = (result ?? {}) as { stackId?: unknown };
  if (!isUuid(stackId)) {
    return lost('It was sent, but Flui no longer knows which copy it was for.');
  }
  const row = await copyRow(db, stackId);
  const observed = { stackId, copyState: row?.state ?? null };
  if (!row || row.gone || row.state === 'leaving') {
    return failed('given_up', 'The copy was given up.', observed);
  }
  if (!row.state) {
    return { state: 'succeeded', observed, says: 'The copy runs.' };
  }
  if (row.state === 'making') {
    return { state: 'waiting', observed, says: 'The copy is being made.' };
  }
  return failed(
    row.state,
    row.error?.trim() ||
      (row.state === 'needs_check'
        ? 'It stopped, and somebody has to check its data.'
        : 'The copy could not be finished.'),
    observed,
  );
}

/** A copy given up, until what was made for it is gone. */
export async function watchCopyGone(
  db: DataSource,
  { args }: OutcomeQuestion,
): Promise<Observation> {
  const stackId = args?.params.stackId;
  if (!isUuid(stackId)) {
    return lost('It was sent, but Flui no longer knows which copy it was for.');
  }
  const row = await copyRow(db, stackId);
  if (!row || row.gone) {
    return { state: 'succeeded', says: 'Nothing of the copy is left.' };
  }
  const observed = { stackId, copyState: row.state };
  return {
    state: 'waiting',
    observed,
    says: row.error?.trim()
      ? `It is being removed. ${row.error.trim()}`
      : 'It is being removed.',
  };
}

async function copyRow(
  db: DataSource,
  stackId: string,
): Promise<CopyRow | undefined> {
  const rows: CopyRow[] = await db.query(COPY, [stackId]);
  return rows[0];
}
