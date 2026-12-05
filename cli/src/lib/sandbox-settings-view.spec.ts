jest.mock('chalk', () => {
  const same = (text: string) => text;
  return {
    __esModule: true,
    default: { green: same, red: same, yellow: same, dim: same },
  };
});

import { sandboxSettingsLines } from './sandbox-settings-view';

describe('sandboxSettingsLines', () => {
  it('says the demo is paused, where each value comes from, and what zero areas means', () => {
    const lines = sandboxSettingsLines({
      enabled: true,
      acceptingClaims: false,
      acceptingClaimsSource: 'set',
      clusterId: 'c1',
      clusterName: 'sbx-contabo',
      clusterSource: 'environment',
      maxSlots: 0,
      maxSlotsSource: 'set',
      claimedAreas: 0,
      updatedAt: null,
    });
    expect(lines).toEqual([
      '   Demo       on',
      '   New areas  paused: guests can look around, nobody new can deploy (set here)',
      '   Cluster    sbx-contabo (from the environment)',
      '   Areas      at most 0, every newcomer goes on the waiting list (set here); 0 held now',
    ]);
  });
});
