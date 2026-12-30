import {
  DEFAULTS_GONE,
  DEFAULTS_ON,
  PSQL,
  statements,
} from './logical-dump-description.util';

/**
 * A dump that goes in over what is there makes its tables again, and whoever
 * makes one gives on it what is given on whatever is made from now on: to
 * somebody who could not read the one that was there. Put aside until it is in.
 * Only what the user of the server makes is concerned, who makes all of it.
 */
const MINE = '(SELECT oid FROM pg_roles WHERE rolname = current_user)';
const WHO = (name: string, isAll: string) =>
  `CASE WHEN ${isAll} THEN 'PUBLIC' ELSE quote_ident(${name}) END`;

export const DEFAULTS_ASIDE = [
  // `defaults_aside`: prints them, and they are no more.
  'defaults_aside() {',
  `  PGCLIENTENCODING=UTF8 ${PSQL} -tA -f /dev/fd/3 3<<'PSQL'`,
  'BEGIN;',
  `SELECT coalesce(jsonb_agg(jsonb_build_object('place', n.nspname, 'kind', d.defaclobjtype, 'on', ${DEFAULTS_ON}, 'given', (SELECT coalesce(jsonb_agg(jsonb_build_object('who', CASE WHEN a.grantee <> 0 THEN pg_get_userbyid(a.grantee) END, 'may', a.privilege_type, 'passes', a.is_grantable)), '[]') FROM aclexplode(d.defaclacl) a))), '[]')`,
  `FROM pg_default_acl d LEFT JOIN pg_namespace n ON n.oid = d.defaclnamespace WHERE d.defaclrole = ${MINE};`,
  ...DEFAULTS_GONE([`WHERE d.defaclrole = ${MINE}`]),
  'COMMIT;',
  'PSQL',
  '}',
  // Those the dump says are there by then, and stay as it says them.
  ...statements('defaults_back', [
    'BEGIN;',
    "SELECT concat_ws(' ', 'ALTER DEFAULT PRIVILEGES', 'IN SCHEMA ' || quote_ident(x->>'place'), v.does) FROM jsonb_array_elements(:'d'::jsonb) x, LATERAL (",
    `  SELECT 1 AS i, format('REVOKE ALL ON %s FROM %s', x->>'on', ${WHO('pg_get_userbyid(o.grantee)', 'o.grantee = 0')}) AS does FROM (SELECT DISTINCT grantee FROM aclexplode(acldefault((CASE x->>'kind' WHEN 'S' THEN 's' ELSE x->>'kind' END)::"char", ${MINE}))) o WHERE x->>'place' IS NULL`,
    `  UNION ALL SELECT 2, format('GRANT %s ON %s TO %s%s', g->>'may', x->>'on', ${WHO("g->>'who'", "g->>'who' IS NULL")}, CASE WHEN (g->>'passes')::boolean THEN ' WITH GRANT OPTION' END) FROM jsonb_array_elements(x->'given') g WHERE g->>'who' IS NULL OR EXISTS (SELECT 1 FROM pg_roles WHERE rolname = g->>'who')) v`,
    `WHERE (x->>'place' IS NULL OR EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = x->>'place')) AND NOT EXISTS (SELECT 1 FROM pg_default_acl d LEFT JOIN pg_namespace n ON n.oid = d.defaclnamespace WHERE d.defaclrole = ${MINE} AND d.defaclobjtype::text = x->>'kind' AND n.nspname IS NOT DISTINCT FROM x->>'place') ORDER BY v.i`,
    String.raw`\gexec`,
    'COMMIT;',
  ]),
  'DEFAULTS=""',
  `as_given() { if [ -n "$DEFAULTS" ]; then DESCRIPTION="$DEFAULTS" defaults_back ${PSQL} > /dev/null || return 1; DEFAULTS=""; fi; }`,
  // A server that is starting again is given a while.
  'given_again() {',
  '  for _ in $(seq 10); do',
  '    if as_given || [ "$(started)" = "$STARTED" ]; then return; fi',
  '    sleep 2',
  '  done',
  '}',
].join('\n');
