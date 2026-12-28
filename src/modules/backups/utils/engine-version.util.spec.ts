import {
  imageServerVersion,
  olderServerNote,
  restoreVersionProblem,
  serverMajor,
} from './engine-version.util';

describe('the major version of a database server', () => {
  it.each([
    ['17.2', 17],
    ['17.2 (Debian 17.2-1.pgdg120+1)', 17],
    ['9.6.24', 9.6],
    ['12.3.1-MariaDB-ubu2404', 12],
    ['', null],
    [undefined, null],
    ['unknown', null],
  ])('reads %s as %s', (version, major) => {
    expect(serverMajor(version)).toBe(major);
  });

  it.each([
    ['ghcr.io/flui-cloud/flui-postgres:17-dev@sha256:c9b3', '17'],
    ['docker.io/library/postgres:17-alpine@sha256:f9cf', '17'],
    ['docker.io/pgvector/pgvector:pg17', '17'],
    ['library/mariadb:12.3-noble', '12.3'],
    ['registry.local:5000/postgres:16.4', '16.4'],
    ['registry.local:5000/postgres', undefined],
    ['postgres:latest', undefined],
    ['ghcr.io/acme/our-database:2024.1', undefined],
  ])('reads the server version of %s as %s', (ref, version) => {
    expect(imageServerVersion(ref)).toBe(version);
  });
});

describe('whether a backup can be restored into a server of another version', () => {
  const physical = (backup?: string, server?: string) =>
    restoreVersionProblem({ backup, server, loadedAsDump: false });

  it('refuses a physical backup in either direction', () => {
    expect(physical('16.4', '17')).toContain('version 16');
    expect(physical('17.2', '16')).toContain('version 16');
    expect(physical('17.2', '17.6')).toBeNull();
  });

  it.each<[string, string, boolean, string, string, RegExp | null]>([
    ['mariadb', 'files', false, '12.3.4-MariaDB', '11.8', /12\.3.*11\.8/],
    ['mariadb', 'files', false, '11.8.10-MariaDB', '11.4', /11\.8.*11\.4/],
    ['mariadb', 'files', false, '11.8.10-MariaDB', '12.3', null],
    ['mariadb', 'files', false, '11.4.2-MariaDB', '11.8', null],
    ['mariadb', 'files', false, '11.8.10-MariaDB', '11', null],
    ['mariadb', 'files', false, '12.3.4-MariaDB', '11', /12\.3.*version 11\./],
    ['mariadb', 'files', false, '12.3.4-MariaDB', '12.0', /12\.3.*12\.0/],
    ['mariadb-dump', 'a dump', true, '12.3.4', '11.8', /12\.3.*11\.8/],
    ['mariadb-dump', 'a dump', true, '11.8', '12.3', null],
    ['postgres-dump', 'a dump', true, '18.4', '17.2', /version 18.*version 17/],
    ['postgres-dump', 'a dump', true, '17.2', '17.0', null],
    ['postgres-dump', 'a dump', true, '16.4', '17.2', null],
    ['postgres-dump', 'a dump', true, 'unknown', '17.2', null],
  ])(
    'lets %s itself decide about %s from another version, and says so when it is a later one: %s %s %s',
    (engine, _what, loadedAsDump, backup, server, note) => {
      const versions = { engine, backup, server, loadedAsDump };
      expect(restoreVersionProblem(versions)).toBeNull();
      if (note) expect(olderServerNote(versions)).toMatch(note);
      else expect(olderServerNote(versions)).toBeNull();
    },
  );

  it('allows what it cannot compare', () => {
    expect(physical(undefined, '17')).toBeNull();
    expect(physical('17.2', undefined)).toBeNull();
  });
});
