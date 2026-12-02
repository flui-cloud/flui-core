import {
  buildStatusReport,
  reportText,
  STATUS_REPORT_FORMAT,
} from './status-report.core';

describe('the status report', () => {
  const report = buildStatusReport({
    now: new Date('2026-12-07T07:00:00Z'),
    version: '0.16.0',
    availableVersion: '0.16.1',
    clusters: [
      {
        id: 'c2',
        name: 'wc',
        status: 'ready',
        nodes: 3,
        securityUpdates: 'off',
        maintenanceWindow: false,
      },
      {
        id: 'c1',
        name: 'control',
        status: 'ready',
        nodes: 1,
        securityUpdates: 'on',
        maintenanceWindow: true,
      },
    ],
    waitingReboot: { c1: 1 },
    updatesOff: { c2: 3 },
    firing: [
      { alertname: 'FluiNodeRebootPending', severity: 'warning' },
      { alertname: 'FluiNodeSecurityUpdatesOff', severity: 'warning' },
      { alertname: 'FluiNodeSecurityUpdatesOff', severity: 'warning' },
    ],
    pendingRequests: 1,
    temporaryGrants: 2,
    rotationPhase: null,
  });

  it('says what it is and carries no application data', () => {
    expect(report.format).toBe(STATUS_REPORT_FORMAT);
    expect(Object.keys(report).sort()).toEqual(
      [
        'access',
        'alerts',
        'clusters',
        'format',
        'generatedAt',
        'installation',
        'sshCa',
      ].sort(),
    );
    expect(report.clusters.map((c) => c.name)).toEqual(['control', 'wc']);
    expect(report.alerts.byRule[0]).toEqual({
      alertname: 'FluiNodeSecurityUpdatesOff',
      count: 2,
    });
    expect(report.installation.updateAvailable).toBe(true);
  });

  it('reads as a few sentences', () => {
    const text = reportText(report);
    expect(text).toContain('Flui 0.16.0, 0.16.1 available.');
    expect(text).toContain(
      'Cluster control (ready): 1 node(s), 1 waiting for a reboot.',
    );
    expect(text).toContain(
      'Cluster wc (ready): 3 node(s), security updates off, no maintenance window.',
    );
    expect(text).toContain('1 request(s) for data access wait for an answer.');
  });
});
