jest.mock('@kubernetes/client-node', () => ({}));

import { MaintenanceNoticeService } from './maintenance-notice.service';

const DAILY = {
  timezone: 'Europe/Rome',
  slots: [
    {
      days: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'],
      start: '04:00',
      durationMinutes: 60,
    },
  ],
};
const EVENING = new Date('2026-12-13T20:00:00Z');

function setup(options: {
  clusters: Array<{ id: string; maintenanceWindow: unknown }>;
  apps: Array<{ id: string; name: string; clusterId: string }>;
  readable?: string[];
  reboots?: string[];
  held?: number;
}) {
  const plannedRestarts = jest.fn(async () => ({
    reboots: options.reboots ?? [],
    softwareRestarts: [],
  }));
  const service = new MaintenanceNoticeService(
    {
      find: async () => options.clusters,
      findOne: async ({ where }: { where: { id: string } }) =>
        options.clusters.find((c) => c.id === where.id) ?? null,
    } as never,
    {
      find: async () => options.apps,
      findOne: async ({ where }: { where: { id: string } }) =>
        options.apps.find((a) => a.id === where.id) ?? null,
    } as never,
    { count: async () => options.held ?? 0 } as never,
    {
      filterReadable: async (_user: unknown, apps: Array<{ id: string }>) =>
        apps.filter(
          (a) => !options.readable || options.readable.includes(a.id),
        ),
    } as never,
    { plannedRestarts } as never,
  );
  return { service, plannedRestarts };
}

describe('maintenance notices for the person reading them', () => {
  it('tells each person about the cluster of their own applications, naming them', async () => {
    const { service } = setup({
      clusters: [{ id: 'space', maintenanceWindow: DAILY }],
      apps: [
        { id: 'a1', name: 'shop', clusterId: 'space' },
        { id: 'a2', name: 'blog', clusterId: 'space' },
      ],
      readable: ['a1'],
      reboots: ['sbx-0'],
    });
    const notices = await service.forCaller({} as never, EVENING);
    expect(notices).toHaveLength(1);
    expect(notices[0].apps).toEqual([{ id: 'a1', name: 'shop' }]);
    expect(notices[0].state).toBe('upcoming');
  });

  it('says nothing to a person with no application on that cluster', async () => {
    const { service, plannedRestarts } = setup({
      clusters: [{ id: 'space', maintenanceWindow: DAILY }],
      apps: [{ id: 'a1', name: 'shop', clusterId: 'space' }],
      readable: [],
      reboots: ['sbx-0'],
    });
    await expect(service.forCaller({} as never, EVENING)).resolves.toEqual([]);
    expect(plannedRestarts).not.toHaveBeenCalled();
  });

  it('says nothing when the window has nothing to do', async () => {
    const { service } = setup({
      clusters: [{ id: 'space', maintenanceWindow: DAILY }],
      apps: [{ id: 'a1', name: 'shop', clusterId: 'space' }],
    });
    await expect(service.forCaller({} as never, EVENING)).resolves.toEqual([]);
  });

  it('reads the nodes of a cluster once a minute, however many people ask', async () => {
    const { service, plannedRestarts } = setup({
      clusters: [{ id: 'space', maintenanceWindow: DAILY }],
      apps: [{ id: 'a1', name: 'shop', clusterId: 'space' }],
      reboots: ['sbx-0'],
    });
    await service.forCaller({} as never, EVENING);
    await service.forCaller({} as never, EVENING);
    await service.forApp('a1', EVENING);
    expect(plannedRestarts).toHaveBeenCalledTimes(1);
  });

  it('answers for one application, with the changes held on it', async () => {
    const { service } = setup({
      clusters: [{ id: 'space', maintenanceWindow: DAILY }],
      apps: [{ id: 'a1', name: 'shop', clusterId: 'space' }],
      held: 1,
    });
    const notice = await service.forApp('a1', EVENING);
    expect(notice?.planned).toEqual([
      'A change held for the window is applied.',
    ]);
  });
});
