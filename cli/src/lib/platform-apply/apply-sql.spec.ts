import {
  classifyLoadErrors,
  installationStateSql,
  parseInstallationState,
  quiesceDatabasesSql,
  quoteLiteral,
  retirePreviousControlSql,
  rolePasswordsSql,
} from './apply-sql';

const OWN = '6c0b8a52-7d1e-4f0a-9b8e-3a2d1c4b5e6f';
const OLD = '0b6f1f9e-2f7a-4c53-9a43-8f1d2a0c5e11';

describe('apply SQL', () => {
  it('keeps only the two errors the load always reports as expected', () => {
    const out = [
      'psql:<stdin>:14: ERROR:  current user cannot be dropped',
      'psql:<stdin>:16: ERROR:  role "fluicloud" already exists',
      'psql:<stdin>:40: ERROR:  database "fluicloud" is being accessed by other users',
      'NOTICE:  database "x" does not exist, skipping',
    ].join('\n');
    const errors = classifyLoadErrors(out, 'fluicloud');
    expect(errors.expected).toHaveLength(2);
    expect(errors.unexpected).toEqual([
      'psql:<stdin>:40: ERROR:  database "fluicloud" is being accessed by other users',
    ]);
  });

  it('does not take another role already existing as expected', () => {
    const errors = classifyLoadErrors(
      'ERROR:  role "zitadel_user" already exists',
      'fluicloud',
    );
    expect(errors.unexpected).toHaveLength(1);
  });

  it('quotes passwords as literals', () => {
    expect(quoteLiteral("a'b")).toBe("'a''b'");
    expect(rolePasswordsSql({ zitadel_user: "p'w" })).toBe(
      `ALTER ROLE "zitadel_user" WITH PASSWORD 'p''w';`,
    );
    expect(() => quoteLiteral('a\0b')).toThrow();
  });

  it('refuses to build a statement around something that is not a cluster id', () => {
    expect(() => retirePreviousControlSql("x' OR '1'='1")).toThrow();
    expect(() => installationStateSql(OWN, 'nope')).toThrow();
  });

  it('refuses new connections before ending the ones held', () => {
    const sql = quiesceDatabasesSql(['fluicloud', 'zitadel']);
    expect(sql.indexOf('ALLOW_CONNECTIONS false')).toBeLessThan(
      sql.indexOf('pg_terminate_backend'),
    );
    expect(sql).toContain(`IN ('fluicloud', 'zitadel')`);
  });

  it('reads the state of the installation', () => {
    expect(parseInstallationState('1|0|2|3\n')).toEqual({
      previousRowPresent: true,
      previousRowRetired: false,
      otherClusters: 2,
      ownApplications: 3,
    });
    expect(() => parseInstallationState('ERROR')).toThrow();
    expect(installationStateSql(OWN, OLD)).toContain(
      `NOT IN ('${OWN}', '${OLD}')`,
    );
  });
});
