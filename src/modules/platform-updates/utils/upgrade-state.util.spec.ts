import { PlatformUpgradeMetadata } from '../interfaces/platform-upgrade.interface';
import { addMissingPhases, progressAt } from './upgrade-state.util';

function meta(keys: string[]): PlatformUpgradeMetadata {
  return {
    phases: keys.map((key) => ({ key, title: key, status: 'done' })),
  } as unknown as PlatformUpgradeMetadata;
}

describe('addMissingPhases', () => {
  it('puts a phase the planning API did not know where it belongs, pending, and keeps the rest', () => {
    const m = meta(['backup', 'manifests', 'images', 'k3s', 'verify']);
    expect(addMissingPhases(m)).toBe(true);
    expect(m.phases.map((p) => [p.key, p.status])).toEqual([
      ['backup', 'done'],
      ['manifests', 'done'],
      ['images', 'done'],
      ['k3s', 'done'],
      ['certificates', 'pending'],
      ['verify', 'done'],
    ]);
    expect(m.phases[4].title).toBe('Update cert-manager and its DNS webhooks');
  });

  it('changes nothing on an update that has every phase', () => {
    const m = meta([
      'backup',
      'manifests',
      'images',
      'k3s',
      'certificates',
      'verify',
    ]);
    const before = JSON.stringify(m);
    expect(addMissingPhases(m)).toBe(false);
    expect(JSON.stringify(m)).toBe(before);
  });
});

describe('progressAt', () => {
  function plan(statuses: Record<string, string>): PlatformUpgradeMetadata {
    return {
      phases: [
        'backup',
        'manifests',
        'images',
        'k3s',
        'certificates',
        'verify',
      ].map((key) => ({ key, title: key, status: statuses[key] ?? 'pending' })),
    } as unknown as PlatformUpgradeMetadata;
  }

  it('counts only the phases that run, so a release that skips most of them does not stall at a fixed share', () => {
    const m = plan({
      backup: 'done',
      manifests: 'skipped',
      k3s: 'skipped',
      certificates: 'skipped',
    });
    expect(progressAt('backup', m)).toBe(0);
    expect(progressAt('images', m)).toBe(20);
    expect(progressAt('verify', m)).toBe(80);
  });

  it('weighs every phase when none is skipped', () => {
    const m = plan({});
    expect(progressAt('images', m)).toBe(25);
    expect(progressAt('verify', m)).toBe(90);
  });
});
