import { AlertEventEntity } from '../entities/alert-event.entity';
import { alertDashboardPath } from './alert-mail.template';

const event = (fields: Partial<AlertEventEntity>) =>
  ({ labels: {}, ...fields }) as AlertEventEntity;

describe('the dashboard page an alert links to', () => {
  it('sends the registry space alert to the registry page', () => {
    expect(alertDashboardPath(event({ fluiKind: 'registry' }))).toBe(
      '/management/registry',
    );
  });

  it('sends the released security fix notice to the Security page', () => {
    expect(alertDashboardPath(event({ fluiKind: 'security' }))).toBe(
      '/management/security',
    );
  });

  it('still prefers the application an alert is about', () => {
    expect(
      alertDashboardPath(event({ fluiKind: 'registry', applicationId: 'a1' })),
    ).toBe('/apps/applications/a1/problems');
  });

  it('sends what is wrong with a server to its problems, or to those of its cluster', () => {
    const about = { fluiKind: 'node', clusterId: 'c1' };
    expect(alertDashboardPath(event({ ...about, nodeInstance: 'web 1' }))).toBe(
      '/monitor/servers/c1/web%201/problems',
    );
    expect(alertDashboardPath(event(about))).toBe('/cluster/c1/problems');
  });

  it('sends failed sign-ins to who tried, around the time it happened', () => {
    const about = event({
      fluiKind: 'node',
      clusterId: 'c1',
      nodeInstance: 'web 1',
      alertname: 'FluiNodeLoginAttempts',
      startsAt: new Date('2026-12-30T10:15:00Z'),
      endsAt: new Date('2026-12-30T11:00:00Z'),
    });
    expect(alertDashboardPath(about)).toBe(
      '/logs/sign-ins/c1/web%201?from=2026-12-30T10:00:00.000Z&to=2026-12-30T11:15:00.000Z',
    );
  });

  it('sends the news of a busy application to its measures', () => {
    expect(
      alertDashboardPath(
        event({ applicationId: 'a1', alertname: 'FluiAppTrafficPeak' }),
      ),
    ).toBe('/apps/applications/a1/monitoring');
  });
});
