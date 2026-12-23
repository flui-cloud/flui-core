jest.mock('chalk', () => {
  const same = (text: string) => text;
  return {
    __esModule: true,
    default: { green: same, red: same, yellow: same, dim: same, bold: same },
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
      clusterStatus: 'ready',
      clusterSource: 'environment',
      maxSlots: 0,
      maxSlotsSource: 'set',
      claimedAreas: 0,
      updatedAt: null,
    });
    expect(lines).toEqual([
      '   Demo       on',
      '   New areas  paused: guests can look around, only people you invited can deploy (set here)',
      '   Cluster    sbx-contabo (from the environment)',
      '   Areas      at most 0, every newcomer goes on the waiting list (set here); 0 held now',
    ]);
  });

  it("says when the guests' cluster is gone, so an open demo takes nobody", () => {
    const base = {
      enabled: true,
      acceptingClaims: true,
      acceptingClaimsSource: 'environment' as const,
      clusterId: 'c1',
      clusterName: 'sandbox-workload-staging',
      clusterSource: 'environment' as const,
      maxSlots: 20,
      maxSlotsSource: 'environment' as const,
      claimedAreas: 0,
      updatedAt: null,
    };
    expect(sandboxSettingsLines({ ...base, clusterStatus: 'deleted' })[2]).toBe(
      '   Cluster    sandbox-workload-staging no longer exists: no guest can get an area until it is ready or another is chosen (from the environment)',
    );
    expect(
      sandboxSettingsLines({ ...base, clusterStatus: 'updating' })[2],
    ).toContain('is updating: no guest can get an area');
    expect(sandboxSettingsLines(base)[2]).toBe(
      '   Cluster    sandbox-workload-staging (from the environment)',
    );
  });

  it('names the request page and whether a token is set, never the token', () => {
    const lines = sandboxSettingsLines({
      enabled: true,
      acceptingClaims: false,
      acceptingClaimsSource: 'set',
      clusterId: 'c1',
      clusterName: 'demo-cluster-2',
      clusterStatus: 'ready',
      clusterSource: 'environment',
      maxSlots: 12,
      maxSlotsSource: 'set',
      claimedAreas: 0,
      trialRequestUrl: 'https://flui.cloud/try#space',
      trialRequestUrlSource: 'set',
      trialRequestToken: true,
      trialRequestTokenSource: 'set',
      updatedAt: null,
    });
    expect(lines.slice(-2)).toEqual([
      '   Requests   https://flui.cloud/try#space (set here)',
      '   Token      set: a service of yours can invite people as they ask (set here)',
    ]);
  });
});
