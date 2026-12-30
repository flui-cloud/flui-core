import {
  FROM_DESCRIPTION,
  ONLY_ITS_OWN,
  PSQL,
  statements,
} from '../../../backups/services/logical-dump-description.util';
import type { DumpFamily } from '../../../backups/services/logical-dump.util';
import { StepFiles, connect } from '../step-scripts.core';

/**
 * The settings that came with a copy have the last word on what a session may
 * do, and for how long: one that anonymizes, by a command of the application,
 * would have to work within them. They are kept beside the data and set once
 * the last step ran on it.
 */
const KEEPS_THEM = `shobj_description(oid, 'pg_authid') LIKE '{"flui": "later"%'`;

/** `forget_later <psql and its options>`, before any are kept. */
export const FORGET_LATER = [
  'forget_later() {',
  `  "$@" -f /dev/fd/3 3<<'PSQL'`,
  `SELECT format('DROP ROLE %I', rolname) FROM pg_roles WHERE ${KEEPS_THEM}`,
  String.raw`\gexec`,
  'PSQL',
  '}',
  'has_later() {',
  `  "$@" -f /dev/fd/3 3<<'PSQL'`,
  `SELECT 'yes' FROM pg_roles WHERE ${KEEPS_THEM};`,
  'PSQL',
  '}',
];

/** Sets them, on a copy that nothing else is done to any more. */
export const settingsFiles = (family: DumpFamily): StepFiles => ({
  main: [
    ...connect(family),
    `PGOPTIONS="$PGOPTIONS ${ONLY_ITS_OWN}"`,
    FROM_DESCRIPTION,
    ...FORGET_LATER,
    'kept_later() {',
    `  "$@" -tA -f /dev/fd/3 3<<'PSQL'`,
    `SELECT shobj_description(oid, 'pg_authid') FROM pg_roles WHERE ${KEEPS_THEM};`,
    'PSQL',
    '}',
    `DESCRIPTION=$(kept_later ${PSQL})`,
    'if [ -z "$DESCRIPTION" ]; then exit 0; fi',
    // By who they are by now: whoever had a name may have another.
    ...statements('by_name', [
      "SELECT jsonb_build_object('settings', coalesce(jsonb_agg(s || jsonb_build_object('role', r.rolname)), '[]')) FROM jsonb_array_elements(:'d'::jsonb->'settings') s LEFT JOIN pg_roles r ON r.oid = (s->>'role')::oid WHERE s->>'role' IS NULL OR r.oid IS NOT NULL;",
    ]),
    ...statements('database_later', ["SELECT :'d'::jsonb->>'database';"]),
    `INTO=$(database_later ${PSQL})`,
    `DESCRIPTION=$(by_name ${PSQL})`,
    `PGDATABASE="$INTO" make_settings ${PSQL} -v only= -v later= > /dev/null`,
    `forget_later ${PSQL} > /dev/null`,
  ].join('\n'),
});
