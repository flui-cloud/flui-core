import { buildStatusReport, StatusReportInputs } from './status-report.core';
import { renderStatusReportMail } from './status-report-mail.template';

const base: StatusReportInputs = {
  now: new Date('2026-12-07T07:00:00Z'),
  version: '0.16.0-rc.21',
  availableVersion: null,
  clusters: [
    {
      id: 'c1',
      name: 'control-cluster-staging-hz',
      status: 'ready',
      nodes: 1,
      securityUpdates: 'on',
      maintenanceWindow: true,
    },
  ],
  waitingReboot: {},
  updatesOff: {},
  firing: [],
  pendingRequests: 0,
  temporaryGrants: 0,
  rotationPhase: null,
  vulnerabilities: {
    state: 'assessed',
    findingsAt: '2026-12-07T06:00:00Z',
    exploited: 0,
    criticalWithFix: 0,
    notAssessed: 0,
  },
  certificates: { endingWithin14Days: 0, endingWithin3Days: 0, notIssued: 0 },
  backups: {
    platform: {
      configured: true,
      lastSuccessAt: '2026-12-07T03:00:00Z',
      fresh: true,
    },
    failedLast24h: 0,
  },
};

const dashboardUrl = 'https://app.staging.example.eu';

describe('the weekly report mail', () => {
  it('leads with what needs attention, in the card the other notices use', () => {
    const report = buildStatusReport({
      ...base,
      availableVersion: '0.16.0-rc.22',
      waitingReboot: { c1: 1 },
      firing: [
        ...Array.from({ length: 54 }, () => ({
          alertname: 'FluiBackupFailed',
          severity: 'warning',
        })),
        { alertname: 'FluiNodeRebootPending', severity: 'warning' },
      ],
      vulnerabilities: { ...base.vulnerabilities!, criticalWithFix: 2 },
      backups: { ...base.backups!, failedLast24h: 1 },
    });

    const mail = renderStatusReportMail(report, { dashboardUrl });

    expect(mail.subject).toBe(
      '[staging.example.eu] Your Flui installation this week',
    );
    expect(mail.text.split('\n')[0]).toBe('Some things need your attention');
    const bullets = mail.text.split('\n').filter((l) => l.startsWith('• '));
    expect(bullets[0]).toBe('• 1 backup failed in the last 24 hours');
    expect(bullets).toContain('• 55 alerts firing');
    expect(bullets).toContain('• 1 node waiting for a reboot');
    expect(bullets).toContain(
      '• 2 critical findings in running images with a fix available',
    );
    expect(mail.text).toContain('0.16.0-rc.21 · 0.16.0-rc.22 available');
    expect(mail.text).toContain(
      '55 firing: FluiBackupFailed ×54, FluiNodeRebootPending ×1',
    );
    expect(mail.text).toContain(
      'Cluster         control-cluster-staging-hz · ready · 1 node · 1 waiting for a reboot · maintenance window set',
    );
    expect(mail.html).toContain('Needs attention');
    expect(mail.html).toContain(
      'https://app.staging.example.eu/icons/logo.png',
    );
    expect(mail.html).toContain('href="https://app.staging.example.eu/"');
    expect(mail.html).toContain('flui env report');
  });

  it('says plainly when nothing needs anyone', () => {
    const mail = renderStatusReportMail(buildStatusReport(base), {
      dashboardUrl: null,
    });

    expect(mail.subject).toBe('Your Flui installation this week');
    expect(mail.text.split('\n')[0]).toBe('Everything is in order');
    expect(mail.html).toContain('All clear');
    expect(mail.html).not.toContain('Open the dashboard');
    expect(mail.text).toContain('0.16.0-rc.21 · up to date');
    expect(mail.text).toContain('All valid for 14 days or more');
  });

  it('names the busiest rules and counts the rest', () => {
    const rules = ['A', 'B', 'C', 'D', 'E', 'F'];
    const mail = renderStatusReportMail(
      buildStatusReport({
        ...base,
        firing: rules.map((alertname) => ({ alertname, severity: 'warning' })),
      }),
      { dashboardUrl },
    );

    expect(mail.text).toContain(
      '6 firing: A ×1, B ×1, C ×1, D ×1, 2 other rules',
    );
  });

  it('treats a missing platform backup and exploited findings as urgent', () => {
    const mail = renderStatusReportMail(
      buildStatusReport({
        ...base,
        vulnerabilities: { ...base.vulnerabilities!, exploited: 1 },
        backups: {
          platform: { configured: false, lastSuccessAt: null, fresh: false },
          failedLast24h: 0,
        },
      }),
      { dashboardUrl },
    );

    expect(mail.html).toContain('Needs attention');
    expect(mail.text).toContain('• No platform backup is configured');
    expect(mail.text).toContain(
      '• 1 finding in running images known to be exploited',
    );
    expect(mail.text).toContain(
      'Platform not configured · 0 failed in the last 24 hours',
    );
  });
});
