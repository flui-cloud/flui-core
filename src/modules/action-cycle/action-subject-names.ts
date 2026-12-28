import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { ActionBinding, subjectTableOf } from './action-cycle.core';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Puts a name where a request would otherwise show an id.
 *
 * A person deciding whether to remove "application 9f68e8cd-…" has to go and
 * look up which one that is; "application flui-managed" they can answer. The
 * name is read once, when the request is raised, and frozen into its sentence.
 */
@Injectable()
export class ActionSubjectNames {
  constructor(private readonly db: DataSource) {}

  async label(
    action: string,
    binding: ActionBinding | undefined,
  ): Promise<ActionBinding | undefined> {
    if (!binding) return binding;
    const table = subjectTableOf(action);
    const [id, backupId] = await Promise.all([
      table &&
        this.read(binding.id, `SELECT name FROM "${table}"`, (row) =>
          row.name?.trim(),
        ),
      this.read(
        binding.backupId,
        'SELECT "createdAt", "volumeName" FROM backup_artifacts',
        backupLabel,
      ),
    ]);
    return {
      ...binding,
      ...(id ? { id } : {}),
      ...(backupId ? { backupId } : {}),
    };
  }

  private async read(
    id: string | undefined,
    select: string,
    labelOf: (row: any) => string | undefined,
  ): Promise<string | undefined> {
    if (!id || !UUID.test(id)) return undefined;
    try {
      const rows: unknown[] = await this.db.query(
        `${select} WHERE id = $1 LIMIT 1`,
        [id],
      );
      return rows[0] ? labelOf(rows[0]) : undefined;
    } catch {
      return undefined;
    }
  }
}

/** The target under its name, whichever parameter of the route carries it. */
export function withNameOf(
  target: { id: string; name?: string } | null | undefined,
  binding: ActionBinding | undefined,
): ActionBinding | undefined {
  const name = target?.name?.trim();
  if (!binding || !name) return binding;
  return Object.fromEntries(
    Object.entries(binding).map(([key, value]) => [
      key,
      value === target?.id ? name : value,
    ]),
  );
}

/** A backup has no name of its own: when it was made, and of what, is what tells it from the others. */
function backupLabel(row: {
  createdAt: Date | string;
  volumeName?: string | null;
}): string | undefined {
  const made = new Date(row.createdAt);
  if (Number.isNaN(made.getTime())) return undefined;
  const day = made.toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
  const volume = row.volumeName ? ` (${row.volumeName})` : '';
  return `made on ${day} at ${made.toISOString().slice(11, 16)} UTC${volume}`;
}
