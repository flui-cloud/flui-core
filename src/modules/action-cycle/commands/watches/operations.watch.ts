import type { DataSource } from 'typeorm';
import { isUuid, operationIdIn } from '../command.core';
import type { Observation } from '../command-observer.service';
import type { OutcomeQuestion } from '../outcome-probe';

interface OperationRow {
  id: string;
  status: string;
  name: string | null;
  error: string | null;
  growthProblem: string | null;
}

const OPEN = new Set(['PENDING', 'IN_PROGRESS']);

const READ = `SELECT id, status::text AS status, "resourceName" AS name, "errorMessage" AS error,
       metadata->>'fsResizeWarning' AS "growthProblem"
  FROM infrastructure_operations`;

/** A change that starts more than one operation is over when all of them are. */
export async function watchOperations(
  db: DataSource,
  question: OutcomeQuestion,
): Promise<Observation> {
  const answer = (question.result ?? {}) as { done?: unknown };
  const named = operationIdIn(question.result) ?? question.operationId;
  const rows: OperationRow[] = await db.query(
    `${READ} WHERE id = $1 OR "commandId" = $2 ORDER BY "createdAt"`,
    [isUuid(named) ? named : null, question.commandId],
  );
  if (rows.length === 0) {
    return answer.done === true
      ? { state: 'succeeded', says: 'It was already done.' }
      : {
          state: 'uncertain',
          reason: 'operation_missing',
          says: 'It was sent, but the work it should have started is not on record.',
        };
  }
  const observed = {
    operations: rows.map(({ id, status }) => ({ id, status })),
  };
  const open = rows.filter((row) => OPEN.has(row.status));
  if (open.length > 0) {
    return {
      state: 'waiting',
      observed,
      says:
        rows.length === 1
          ? 'In progress.'
          : `${rows.length - open.length} of ${rows.length} parts done.`,
    };
  }
  const wrong = rows.filter((row) => row.status !== 'COMPLETED');
  if (wrong.length === 0) {
    return { state: 'succeeded', observed, says: 'Completed.' };
  }
  return {
    state: 'failed',
    reason: wrong.some((row) => row.status === 'FAILED')
      ? 'failed'
      : 'cancelled',
    observed,
    says: wrong
      .map(
        (row) =>
          `${row.name ?? 'One part'}: ${row.error?.trim() || (row.status === 'FAILED' ? 'it failed.' : 'it was cancelled.')}`,
      )
      .join(' '),
  };
}

/** Growing a disk is two things, and the second can fail on an operation marked as completed. */
export async function watchStorageGrowth(
  db: DataSource,
  question: OutcomeQuestion,
): Promise<Observation> {
  const seen = await watchOperations(db, question);
  if (seen.state !== 'succeeded') return seen;
  const named = operationIdIn(question.result) ?? question.operationId;
  const rows: OperationRow[] = await db.query(`${READ} WHERE id = $1`, [
    isUuid(named) ? named : null,
  ]);
  return rows[0]?.growthProblem
    ? {
        state: 'failed',
        reason: 'not_usable_yet',
        observed: seen.observed,
        says: 'The disk was made larger at the provider, but the server cannot use the new space yet.',
      }
    : { ...seen, says: 'The storage is larger and ready to use.' };
}
