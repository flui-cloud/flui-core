import { RebuildRecord } from './rebuild-record';
import {
  REBUILD_STEPS,
  nextStep,
  rebuildWarnings,
  stepViews,
} from './rebuild-steps';

const record = (steps: RebuildRecord['steps']): RebuildRecord => ({
  id: 'rb-1',
  startedAt: '2026-12-20T10:00:00Z',
  steps,
});

describe('rebuild steps', () => {
  it('follows the ten steps of the plan, in order', () => {
    expect(REBUILD_STEPS.map((s) => s.id)).toEqual([
      'find',
      'open',
      'create',
      'apply',
      'login',
      'zones',
      'plan',
      'rebuild',
      'verify',
      'close',
    ]);
  });

  it('fills the next command with what earlier steps recorded', () => {
    const r = record({
      find: {
        at: 't',
        facts: { bundle: '/d/keybundle.age', dump: '/d/flui-pg.dump.gz.enc' },
      },
    });
    const next = nextStep(r)!;
    expect(next.id).toBe('open');
    expect(next.command(r)).toBe(
      'flui backup platform restore --bundle /d/keybundle.age --dump /d/flui-pg.dump.gz.enc --out ./flui-rebuild',
    );
  });

  it('never puts the key itself in a command', () => {
    const r = record({
      find: { at: 't' },
      open: { at: 't', facts: { dir: '/r', fingerprint: 'ab12' } },
    });
    const create = nextStep(r)!;
    expect(create.id).toBe('create');
    expect(create.command(r)).toContain('/r/install-keys.env');
    expect(create.command(r)).not.toContain('ab12');
  });

  it('warns when the new installation runs with another key than the backup needs', () => {
    expect(
      rebuildWarnings(
        record({
          open: { at: 't', facts: { fingerprint: 'aaaa' } },
          create: { at: 't', facts: { fingerprint: 'bbbb' } },
        }),
      ),
    ).toHaveLength(1);
  });

  it('marks what is done and has no next step once closed', () => {
    const all = Object.fromEntries(
      REBUILD_STEPS.map((s) => [s.id, { at: 't' }]),
    ) as RebuildRecord['steps'];
    expect(nextStep(record(all))).toBeNull();
    expect(stepViews(record({ find: { at: 't' } }))[0].done).toBe(true);
  });
});
