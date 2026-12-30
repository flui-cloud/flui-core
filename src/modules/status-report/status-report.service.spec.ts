jest.mock('@kubernetes/client-node', () => ({}));

import { InboxBellService } from '../inbox/inbox-bell.service';
import { buildStatusReport } from './status-report.core';
import { StatusReportService } from './status-report.service';

const NOW = new Date('2026-12-28T07:00:00Z');
const report = buildStatusReport({
  now: NOW,
  version: '1.0.0',
  availableVersion: null,
  clusters: [],
  waitingReboot: {},
  updatesOff: {},
  firing: [{ alertname: 'FluiNodeDown', severity: 'critical' }],
  pendingRequests: 0,
  temporaryGrants: 0,
  rotationPhase: null,
  vulnerabilities: null,
  certificates: null,
  backups: null,
});

function build(
  mailFrom?: string,
  ring = jest.fn().mockResolvedValue(undefined),
  muted: string[] = [],
) {
  const send = jest.fn().mockResolvedValue(undefined);
  const users = {
    find: jest.fn().mockResolvedValue([
      { id: 'u1', email: 'ada@example.test' },
      { id: 'u2', email: null },
    ]),
  };
  const moduleRef = {
    get: (what: unknown) => (what === InboxBellService ? { ring } : { send }),
  };
  const service = new StatusReportService(
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    users as never,
    {} as never,
    {} as never,
    {
      get: (key: string) => (key === 'MAIL_FROM' ? mailFrom : undefined),
    } as never,
    moduleRef as never,
    undefined,
    undefined,
    { find: async () => muted.map((userId) => ({ userId })) } as never,
  );
  jest.spyOn(service, 'report').mockResolvedValue(report);
  return { service, ring, send };
}

describe('the weekly report', () => {
  it('reaches the Inbox of every administrator, where no email is set up too', async () => {
    const { service, ring, send } = build();
    await service.tellWeekly(NOW);
    expect(ring).toHaveBeenCalledWith(
      ['u1', 'u2'],
      expect.objectContaining({
        title: 'This week: some things need your attention',
        summary: '1 critical alert firing',
        severity: 'critical',
        notice: true,
        startsAt: new Date('2026-12-28T00:00:00Z'),
        link: '/monitor',
        needs: [],
      }),
    );
    expect(send).not.toHaveBeenCalled();
  });

  it('is mailed even when the Inbox fails', async () => {
    const { service, send } = build(
      'flui@example.test',
      jest.fn().mockRejectedValue(new Error('no')),
    );
    await service.tellWeekly(NOW);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ to: [{ email: 'ada@example.test' }] }),
    );
  });

  it('stays in the Inbox of who turned its email off', async () => {
    const { service, ring, send } = build('flui@example.test', undefined, [
      'u1',
    ]);
    await service.tellWeekly(NOW);
    expect(ring).toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
});
