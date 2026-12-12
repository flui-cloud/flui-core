import { noGroupLabel, scalingModeLabel } from './scaling-consequence';

describe('the alarm-only mode name', () => {
  it('names the person’s own servers, not the provider code', () => {
    expect(noGroupLabel({ provider: 'byos', canProvision: false }).label).toBe(
      'Alarm only — Flui cannot add nodes to your own servers',
    );
    expect(
      scalingModeLabel({
        provider: 'byos',
        canProvision: false,
        provision: 'manual',
        maxMonthlyCost: null,
        maxNodes: 1,
      }).label,
    ).toBe('Alarm only — Flui cannot add nodes to your own servers');
  });

  it('names any other provider that cannot add nodes', () => {
    expect(noGroupLabel({ provider: 'ovh', canProvision: false }).label).toBe(
      'Alarm only — Flui cannot add nodes on ovh',
    );
  });
});
