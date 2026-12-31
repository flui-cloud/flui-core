jest.mock('@kubernetes/client-node', () => ({}));
import { ClusterStatus } from '../../infrastructure/clusters/entities/cluster.entity';
import { ExpectedAlertsService } from './expected-alerts.service';

const MADE = new Date('2026-12-31T14:29:18Z');
const after = (minutes: number) => new Date(MADE.getTime() + minutes * 60_000);

describe('ExpectedAlertsService', () => {
  const kept = async (
    event: { source?: string; startsAt?: Date; alertname?: string },
    cluster: { status?: ClusterStatus; metadata?: unknown } = {},
  ) => {
    const service = new ExpectedAlertsService(
      {
        find: async () => [
          { id: 'w', status: ClusterStatus.CREATING, metadata: {}, ...cluster },
        ],
      } as never,
      {
        findOne: async ({ where }: { where: { serverName: string } }) =>
          where.serverName === 'w-master' ? { createdAt: MADE } : null,
        find: async () => [{ ipAddress: '203.0.113.7', privateIp: '10.0.0.2' }],
      } as never,
    );
    const raised = {
      event: {
        clusterId: 'w',
        alertname: event.alertname ?? 'FluiNodeLoginWithoutCertificate',
        startsAt: event.startsAt ?? after(4),
        labels: {
          hostname: 'w-master',
          source_ip: event.source ?? '203.0.113.7',
        },
      },
    };
    return (await service.unexpected([raised])).length === 1;
  };

  it('leaves out Flui signing in to prepare a server it just made', async () => {
    expect(await kept({})).toBe(false);
    expect(
      await kept(
        { source: '10.8.0.1' },
        { metadata: { controlSeenAt: '10.8.0.1' } },
      ),
    ).toBe(false);
  });

  it('keeps the same sign-in from anywhere else, or once the server is made', async () => {
    expect(await kept({ source: '198.51.100.9' })).toBe(true);
    expect(await kept({ source: '10.8.0.1' })).toBe(true);
    expect(await kept({ startsAt: after(45) })).toBe(true);
  });

  it('leaves out whatever happens on a cluster being deleted', async () => {
    const down = { alertname: 'FluiAppDown' };
    expect(await kept(down, { status: ClusterStatus.DELETING })).toBe(false);
    expect(await kept(down)).toBe(true);
  });
});
