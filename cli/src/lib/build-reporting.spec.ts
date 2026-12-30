import { repairLines, reportingLines } from './build-reporting';

const api = { id: 'a1', name: 'shop-api' };
const web = { id: 'a2', name: 'shop-web' };

describe('whether builds can report back', () => {
  it('names the applications that share the secret, and counts the hidden ones', () => {
    const text = reportingLines('shop-api', {
      repository: 'acme/shop',
      needsRepair: true,
      applications: [api, web],
      hiddenApplications: 1,
    }).join('\n');
    expect(text).toContain('acme/shop');
    expect(text).toContain('• shop-api');
    expect(text).toContain('• shop-web');
    expect(text).toContain('1 more that you cannot see');
  });

  it('claims no more than it knows when nothing conflicts', () => {
    expect(
      reportingLines('shop-api', {
        repository: 'acme/shop',
        needsRepair: false,
        applications: [],
        hiddenApplications: 0,
      }),
    ).toEqual(['No conflicting build secret found on acme/shop.']);
  });

  it('puts a lost connection before anything else', () => {
    expect(
      reportingLines('shop-api', {
        repository: 'acme/shop',
        connectionProblem: 'Flui can no longer see acme/shop on GitHub.',
        needsRepair: false,
        applications: [api],
        hiddenApplications: 0,
      })[0],
    ).toContain('can no longer see');
  });

  it('says so when there is no repository', () => {
    expect(
      reportingLines('cache', {
        repository: null,
        needsRepair: false,
        applications: [],
        hiddenApplications: 0,
      })[0],
    ).toContain('not built from a connected repository');
  });
});

describe('what a repair did', () => {
  it('lists what it touched, and what it left alone with the reason and the remedy', () => {
    const text = repairLines({ repaired: [api], skipped: [web] }).join('\n');
    expect(text).toContain('✓ shop-api');
    expect(text).toContain('does not read the shared secret:\n  • shop-web');
    expect(text).toContain('flui deploy');
  });

  it('mentions nothing left alone when all were touched', () => {
    expect(repairLines({ repaired: [api, web], skipped: [] })).toHaveLength(3);
  });

  it('says that nothing changed when there was nothing to do', () => {
    expect(repairLines({ repaired: [], skipped: [] })).toEqual([
      'Nothing to repair: nothing was changed.',
    ]);
  });
});
