import { migrationsBetween } from './release-range.util';

const RELEASES = [
  { version: '0.16.0-rc.14', migrations: 0 },
  { version: '0.16.0-rc.12', migrations: 1 },
  { version: '0.16.0-rc.7', migrations: 1 },
  { version: '0.16.0-rc.5', migrations: 4 },
  { version: '0.16.0-rc.4', migrations: 1 },
  { version: '0.16.0-rc.3', migrations: 0 },
  { version: '0.16.0-rc.1', migrations: 6 },
];

describe('migrationsBetween', () => {
  it('counts the migrations of every release an update skips', () => {
    expect(migrationsBetween(RELEASES, '0.16.0-rc.3', '0.16.0-rc.14')).toBe(7);
  });

  it('leaves out the installed release and those after the target', () => {
    expect(migrationsBetween(RELEASES, '0.16.0-rc.4', '0.16.0-rc.7')).toBe(5);
    expect(migrationsBetween(RELEASES, '0.16.0-rc.13', '0.16.0-rc.14')).toBe(0);
  });

  it('counts nothing for a target that is not newer', () => {
    expect(migrationsBetween(RELEASES, '0.16.0-rc.14', '0.16.0-rc.14')).toBe(0);
  });

  it('orders a final release after its candidates', () => {
    expect(
      migrationsBetween(
        [...RELEASES, { version: '0.16.0', migrations: 2 }],
        '0.16.0-rc.12',
        '0.16.0',
      ),
    ).toBe(2);
  });
});
