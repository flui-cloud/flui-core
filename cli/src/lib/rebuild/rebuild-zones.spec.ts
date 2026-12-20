jest.mock('chalk', () => {
  const same = (text: string) => text;
  return { __esModule: true, default: { bold: same, green: same } };
});
jest.mock('../cluster-listing', () => ({
  listClusters: async () => ({
    clusters: [
      { id: 'lost', name: 'old', clusterType: 'control' },
      { id: 'new', name: 'control-b', clusterType: 'control' },
    ],
  }),
}));

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RebuildJournal } from './rebuild-record';
import { rebuildZones, zonesToMove } from './rebuild-zones';

const assignment = (dnsZoneId: string, zoneName: string) =>
  ({
    id: `a-${dnsZoneId}`,
    dnsZoneId,
    dnsZone: { zoneName, dnsProvider: 'hetzner' },
    wildcardCertificate: true,
    reconciliationStatus: 'IN_SYNC',
  }) as never;

describe('zonesToMove', () => {
  it('moves only the domains the new cluster does not serve yet', () => {
    expect(
      zonesToMove(
        [assignment('z1', 'example.com'), assignment('z2', 'example.org')],
        [assignment('z2', 'example.org')],
      ).map((m) => m.zoneName),
    ).toEqual(['example.com']);
  });
});

describe('rebuildZones', () => {
  let base: string;
  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'flui-rbz-'));
  });
  afterEach(() => rmSync(base, { recursive: true, force: true }));

  const dns = (lost: unknown[]) => ({
    listAssignments: jest.fn(async (id: string) => (id === 'lost' ? lost : [])),
    assignZone: jest.fn(async () => ({})),
  });

  it('assigns the lost domains to the new control cluster once confirmed, and notes the step', async () => {
    const journal = new RebuildJournal(base);
    journal.start();
    const client = dns([assignment('z1', 'example.com')]);
    await rebuildZones({
      lostClusterId: 'lost',
      journal,
      confirm: async () => true,
      log: () => undefined,
      dns: client as never,
    });
    expect(client.assignZone).toHaveBeenCalledWith('new', {
      dnsZoneId: 'z1',
      wildcardCertificate: true,
      certificateProvider: undefined,
      acmeEmail: undefined,
    });
    expect(journal.active()?.steps.zones?.facts?.zones).toBe('example.com');
  });

  it('changes nothing and leaves the step open when the person says no', async () => {
    const journal = new RebuildJournal(base);
    journal.start();
    const client = dns([assignment('z1', 'example.com')]);
    await rebuildZones({
      lostClusterId: 'lost',
      journal,
      confirm: async () => false,
      log: () => undefined,
      dns: client as never,
    });
    expect(client.assignZone).not.toHaveBeenCalled();
    expect(journal.active()?.steps.zones).toBeUndefined();
  });
});
