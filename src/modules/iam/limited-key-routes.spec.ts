import { readdirSync, readFileSync, statSync } from 'fs';
import { join } from 'path';

/**
 * What a key limited to some projects or applications may still do behind a
 * management section, and why. A new exception fails here until it says so.
 */
const OPEN: Record<string, string> = {
  'app-migration.controller.ts create': 'assertCanMigrate',
  'app-migration.controller.ts cutover': 'assertDrivable',
  'app-migration.controller.ts destroySource': 'assertDrivable',
  'app-migration.controller.ts abort': 'assertDrivable',
  'db-migration.controller.ts create': 'assertCanMigrate',
  'db-migration.controller.ts cutover': 'assertDrivable',
  'db-migration.controller.ts abort': 'assertDrivable',
  'full-migration.controller.ts create': 'assertCanMigrate',
  'full-migration.controller.ts cutover': 'assertDrivable',
  'full-migration.controller.ts destroySource': 'assertDrivable',
  'full-migration.controller.ts abort': 'assertDrivable',
  'restore-jobs.controller.ts preview': 'assertReaches',
  'restore-jobs.controller.ts create': 'assertReaches',
  'backup-artifacts.controller.ts restoreDatabase': 'assertReaches',
  'scaling.controller.ts whatIf': 'writes nothing',
  'scaling.controller.ts removalPreview': 'writes nothing',
  'scaling.controller.ts cost': 'writes nothing',
  'iam.controller.ts accessPreview': 'writes nothing',
};

function controllers(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) return controllers(full);
    return entry.endsWith('.controller.ts') ? [full] : [];
  });
}

describe('routes open to a limited key behind a management section', () => {
  const found = new Map<string, string>();
  for (const path of controllers(join(__dirname, '..'))) {
    const [, ...marked] = readFileSync(path, 'utf8').split(
      '@OpenToLimitedKey()',
    );
    for (const text of marked) {
      const handler = /\n {2}(?:async )?(\w+)\(/.exec(text);
      const body = text.slice(handler?.index, text.indexOf('\n  }\n'));
      found.set(`${path.split('/').pop()} ${handler?.[1]}`, body);
    }
  }

  it('are the ones named here', () => {
    expect([...found.keys()].sort()).toEqual(Object.keys(OPEN).sort());
  });

  it('ask about the application where they change something', () => {
    for (const [route, why] of Object.entries(OPEN)) {
      if (why === 'writes nothing') continue;
      expect(`${route}: ${found.get(route)}`).toContain(`.${why}(`);
    }
  });
});
