jest.mock('chalk', () => {
  const same = (text: string) => text;
  const chalk: any = new Proxy(same, { get: () => chalk });
  return { __esModule: true, default: chalk };
});

import type { RealDataPlan } from './stack-copy-client';
import { cloneLines, realDataPlanLines } from './stack-copy-view';

const shown = (choice: object): string =>
  realDataPlanLines({
    choices: [{ component: 'db', engine: 'postgres', use: 'copy', ...choice }],
    databases: [],
    startsEmpty: [],
    dataKeys: [],
    notAnonymized: [],
    refused: [],
    notes: [],
    confirm: 'Shop',
  } as unknown as RealDataPlan).join('\n');

const BACKUPS = [{ artifactId: 'b1', takenAt: '2026-12-20T10:00:00.000Z' }];

describe('the backups a copy can start from, in the plan', () => {
  it('says why there is none, and how to have a new one', () => {
    const out = shown({
      backups: [],
      noBackups: { code: 'none', reason: 'There is no backup of it.' },
      newBackup: { possible: true },
    });
    expect(out).toContain('db  There is no backup of it.');
    expect(out).toContain('--data db=backup:new takes a new one first');
  });

  it('says why no new one can be taken, beside those there are', () => {
    const out = shown({
      backups: BACKUPS,
      newBackup: {
        possible: false,
        code: 'not_protected',
        reason: 'Nothing backs it up.',
      },
    });
    expect(out).toContain('b1  2026-12-20T10:00:00Z');
    expect(out).toContain('no new one: Nothing backs it up.');
    expect(out).not.toContain('backup:new');
  });

  it('says once what is the reason of both', () => {
    const why = { code: 'not_allowed', reason: 'You may not copy it.' };
    const out = shown({
      backups: [],
      noBackups: why,
      newBackup: { possible: false, ...why },
    });
    expect(out.split(why.reason)).toHaveLength(2);
  });

  it('says nothing of what has no backups, nor for a server that does not say', () => {
    const why = { code: 'not_supported', reason: 'Only databases.' };
    const none = {
      backups: [],
      noBackups: why,
      newBackup: { possible: false, ...why },
    };
    for (const choice of [none, { backups: [] }, {}]) {
      expect(shown(choice)).not.toContain('Backups it can start from');
    }
  });
});

describe('a permanent copy', () => {
  it.each([true, false, null])(
    'says while it is made whether it can reach its original: %s',
    (reachesOriginal) => {
      const lines = cloneLines({
        stackId: 's2',
        name: 'Shop 2',
        state: 'making',
        copyOf: 'Shop',
        reachesOriginal,
        components: [],
      } as never).join('\n');
      expect(lines.includes('Nothing separates the networks')).toBe(
        reachesOriginal === true,
      );
    },
  );
});
