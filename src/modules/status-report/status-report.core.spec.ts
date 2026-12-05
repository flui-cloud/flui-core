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

  it('adds the security, certificate and backup blocks only when they were read', () => {
    const full = buildStatusReport({
      now: new Date('2026-12-07T07:00:00Z'),
      version: '0.16.0',
      availableVersion: null,
      clusters: [],
      waitingReboot: {},
      updatesOff: {},
      firing: [],
      pendingRequests: 0,
      temporaryGrants: 0,
      rotationPhase: null,
      vulnerabilities: {
        state: 'act',
        findingsAt: '2026-12-07T05:05:00Z',
        exploited: 1,
        criticalWithFix: 4,
        notAssessed: 2,
      },
      certificates: {
        endingWithin14Days: 2,
        endingWithin3Days: 1,
        notIssued: 0,
      },
      backups: {
        platform: { configured: true, lastSuccessAt: null, fresh: false },
        failedLast24h: 3,
      },
    });
    expect(full.vulnerabilities?.exploited).toBe(1);
    expect(full.certificates?.endingWithin3Days).toBe(1);
    expect(full.backups?.failedLast24h).toBe(3);
    const text = reportText(full);
    expect(text).toContain(
      'Running images: 1 finding(s) known to be exploited, 4 critical with a fix available.',
    );
    expect(text).toContain(
      'Certificates: 2 ending within 14 days (1 within 3), 0 not issued.',
    );
    expect(text).toContain(
      'The last platform backup (never) is older than its schedule promises.',
    );
    expect(text).toContain('3 backup(s) failed in the last 24 hours.');

    expect(Object.keys(report)).not.toContain('vulnerabilities');
    expect(reportText(report)).not.toContain('platform backup');
  });

  it('says plainly when no platform backup exists', () => {
    const none = buildStatusReport({
      now: new Date('2026-12-07T07:00:00Z'),
      version: '0.16.0',
      availableVersion: null,
      clusters: [],
      waitingReboot: {},
      updatesOff: {},
      firing: [],
      pendingRequests: 0,
      temporaryGrants: 0,
      rotationPhase: null,
      backups: {
        platform: { configured: false, lastSuccessAt: null, fresh: false },
        failedLast24h: 0,
      },
    });
    expect(reportText(none)).toContain('No platform backup is configured.');
  });
});
