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
  it('follows the eleven steps of the plan, in order', () => {
    expect(REBUILD_STEPS.map((s) => s.id)).toEqual([
      'find',
      'open',
      'create',
      'apply',
      'login',
      'ssh-ca',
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
      'flui backup platform restore --bundle /d/keybundle.age --dump /d/flui-pg.dump.gz.enc --check',
    );
  });

  it('checks the applications on the new control cluster, not the lost one', () => {
    const r = record({
      open: { at: 't', facts: { installation: 'lost-id' } },
      plan: { at: 't', facts: { from: 'lost-id', to: 'new-id' } },
    });
    const verify = REBUILD_STEPS.find((s) => s.id === 'verify')!;
    expect(verify.command(r)).toBe('flui app list --cluster new-id');
  });

  it('applies the downloaded backup, never a plaintext folder', () => {
    const facts = {
      bundle: '/d/keybundle.age',
      dump: '/d/flui-pg.dump.gz.enc',
    };
    const r = record({
      find: { at: 't', facts },
      open: { at: 't', facts },
      create: { at: 't' },
    });
    expect(nextStep(r)!.command(r)).toBe(
      'flui backup platform apply --bundle /d/keybundle.age --dump /d/flui-pg.dump.gz.enc',
    );
  });

  it('closes by deleting only the downloaded files', () => {
    const all = Object.fromEntries(
      REBUILD_STEPS.map((s) => [s.id, { at: 't' }]),
    ) as RebuildRecord['steps'];
    const close = REBUILD_STEPS.at(-1)!;
    expect(
      close.command({
        ...record(all),
        steps: {
          ...all,
          find: { at: 't', facts: { bundle: '/d/k.age', dump: '/d/p.enc' } },
        },
      }),
    ).toBe('rm /d/k.age /d/p.enc && flui env rebuild close');
  });

  it('never puts the key itself in a command', () => {
    const r = record({
      find: { at: 't' },
      open: {
        at: 't',
        facts: { bundle: '/d/keybundle.age', fingerprint: 'ab12' },
      },
    });
    const create = nextStep(r)!;
    expect(create.id).toBe('create');
    expect(create.command(r)).toContain(
      '$(flui backup platform restore --bundle /d/keybundle.age --print-key)',
    );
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
