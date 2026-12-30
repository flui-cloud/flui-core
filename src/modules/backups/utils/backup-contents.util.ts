import { MOST } from '../../stacks/data/real/engines/ferretdb-documents.core';
import type { DumpContents } from '../services/logical-dump-postgres.util';

type Summary = Record<string, unknown> | null | undefined;

const LARGE =
  'This backup holds more than Flui has seen come back from one of FerretDB, which is ' +
  `${MOST}: taking and restoring it can take hours.`;

export function contentsOf(summary: Summary): DumpContents | undefined {
  return summary?.contents as DumpContents | undefined;
}

/**
 * What a person has to know before counting on this backup, or null.
 *
 * `currentDatabase` is the one the newest dump found the data in: a dump taken
 * before dumps looked for it recorded only the declared name, and when the two
 * differ it copied the wrong one.
 */
export function contentsNote(
  summary: Summary,
  currentDatabase?: string,
): string | null {
  const contents = contentsOf(summary);
  if (contents) {
    const missing = contents.leftOut?.length
      ? ` Not included: ${contents.leftOut.join(', ')}.`
      : '';
    if (contents.tables === 0) {
      return `The database ${contents.database} held no tables, so this backup is empty.${missing}`;
    }
    return (
      [
        missing &&
          `Only the database ${contents.database} is in this backup.${missing}`,
        contents.isWithoutUsers &&
          'The users somebody made in it could not be read, so they are not in this backup.',
        contents.isLarge && LARGE,
      ]
        .filter(Boolean)
        .join(' ') || null
    );
  }
  const declared = (summary?.identities as { database?: string } | undefined)
    ?.database;
  return currentDatabase && declared && declared !== currentDatabase
    ? `This backup holds the database ${declared}, but the data is in ${currentDatabase}. Do not restore from it.`
    : null;
}
