import { nodeMaintenanceRows } from './node-status.core';

describe('the maintenance state of each node', () => {
  it('joins what the node reports with what Kubernetes says, and never guesses', () => {
    const rows = nodeMaintenanceRows(
      [
        { id: 's2', serverName: 'worker-1' },
        { id: 's1', serverName: 'master-0' },
        { id: 's3', serverName: 'worker-2' },
      ],
      {
        updates: { 'master-0': 1, 'worker-1': 0 },
        reboot: { 'master-0': 1, 'worker-1': 0 },
        since: { 'master-0': 1764669600, 'worker-1': 0 },
        packages: { 'master-0': 3 },
        boot: { 'master-0': 1764500000, 'worker-1': 1764500000 },
      },
      { 'master-0': { marked: true, schedulable: false } },
    );
    expect(rows.map((r) => r.name)).toEqual([
      'master-0',
      'worker-1',
      'worker-2',
    ]);
    expect(rows[0]).toMatchObject({
      securityUpdates: true,
      rebootRequired: true,
      waitingSince: '2025-12-02T10:00:00.000Z',
      packages: 3,
      marked: true,
      schedulable: false,
    });
    expect(rows[1]).toMatchObject({
      securityUpdates: false,
      rebootRequired: false,
      waitingSince: null,
      packages: null,
    });
    expect(rows[2]).toMatchObject({
      securityUpdates: null,
      rebootRequired: null,
      lastBoot: null,
      marked: false,
    });
  });

  it('tells a node running with the memory protection from one that waits for K3s to restart, or has none yet', () => {
    const rows = nodeMaintenanceRows(
      [
        { id: 'a', serverName: 'a' },
        { id: 'b', serverName: 'b' },
        { id: 'c', serverName: 'c' },
        { id: 'd', serverName: 'd' },
      ],
      {
        updates: {},
        reboot: {},
        since: {},
        packages: {},
        boot: {},
        memory: { a: 1, b: 1, c: 0 },
        k3sRestart: { a: 0, b: 1, c: 0 },
      },
      {},
    );
    expect(rows.map((r) => r.memoryProtection)).toEqual([
      'on',
      'restart',
      'off',
      null,
    ]);
  });
});
