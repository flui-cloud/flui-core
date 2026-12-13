import { MaintenanceWindow, nextSlot } from './maintenance-window.core';
import { maintenanceNotice, plannedLines } from './maintenance-notice.core';

const daily: MaintenanceWindow = {
  timezone: 'Europe/Rome',
  slots: [
    {
      days: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'],
      start: '04:00',
      durationMinutes: 60,
    },
  ],
};
const weekly: MaintenanceWindow = {
  timezone: 'UTC',
  slots: [{ days: ['tue'], start: '02:00', durationMinutes: 120 }],
};
const reboot = { reboots: 1, softwareRestarts: 0, held: 0 };
const nothing = { reboots: 0, softwareRestarts: 0, held: 0 };

describe('nextSlot', () => {
  it('gives the start and the end of the slot open now', () => {
    const slot = nextSlot(daily, new Date('2026-12-14T03:30:00Z'));
    expect(slot?.start.toISOString()).toBe('2026-12-14T03:00:00.000Z');
    expect(slot?.end.toISOString()).toBe('2026-12-14T04:00:00.000Z');
  });

  it('gives the next slot once today has closed', () => {
    const slot = nextSlot(daily, new Date('2026-12-14T04:00:00Z'));
    expect(slot?.start.toISOString()).toBe('2026-12-15T03:00:00.000Z');
  });
});

describe('maintenanceNotice', () => {
  it('says nothing when the window has nothing to do', () => {
    expect(
      maintenanceNotice({
        clusterId: 'c',
        window: daily,
        planned: nothing,
        now: new Date('2026-12-13T20:00:00Z'),
      }),
    ).toBeNull();
  });

  it('says nothing without a window', () => {
    expect(
      maintenanceNotice({
        clusterId: 'c',
        window: null,
        planned: reboot,
        now: new Date('2026-12-13T20:00:00Z'),
      }),
    ).toBeNull();
  });

  it('announces a restart the evening before, in the window time zone', () => {
    const notice = maintenanceNotice({
      clusterId: 'c',
      window: daily,
      planned: reboot,
      now: new Date('2026-12-13T20:00:00Z'),
    });
    expect(notice).toEqual({
      clusterId: 'c',
      state: 'upcoming',
      opensAt: '2026-12-14T03:00:00.000Z',
      closesAt: '2026-12-14T04:00:00.000Z',
      timezone: 'Europe/Rome',
      planned: ['A server restarts to finish installing its security updates.'],
      effect:
        'your applications may stop for a few minutes while a server restarts',
      says: 'Maintenance on Mon 14 Dec, 04:00–05:00 Europe/Rome: your applications may stop for a few minutes while a server restarts.',
    });
  });

  it('says it is under way while the window is open', () => {
    const notice = maintenanceNotice({
      clusterId: 'c',
      window: daily,
      planned: { reboots: 0, softwareRestarts: 1, held: 0 },
      now: new Date('2026-12-14T03:20:00Z'),
    });
    expect(notice?.state).toBe('open');
    expect(notice?.says).toBe(
      'Maintenance until 05:00 Europe/Rome: your applications may restart once.',
    );
  });

  it('waits until a day before a weekly window', () => {
    const args = { clusterId: 'c', window: weekly, planned: reboot };
    // 2026-12-15 is a Tuesday.
    expect(
      maintenanceNotice({ ...args, now: new Date('2026-12-13T12:00:00Z') }),
    ).toBeNull();
    expect(
      maintenanceNotice({ ...args, now: new Date('2026-12-14T12:00:00Z') })
        ?.state,
    ).toBe('upcoming');
  });

  it('names held changes when nothing restarts', () => {
    const notice = maintenanceNotice({
      clusterId: 'c',
      window: daily,
      planned: { reboots: 0, softwareRestarts: 0, held: 2 },
      now: new Date('2026-12-13T20:00:00Z'),
    });
    expect(notice?.planned).toEqual([
      '2 changes held for the window are applied.',
    ]);
    expect(notice?.says).toMatch(/the changes held for it are applied\.$/);
  });
});

describe('plannedLines', () => {
  it('counts several servers, one at a time', () => {
    expect(plannedLines({ reboots: 2, softwareRestarts: 3, held: 1 })).toEqual([
      '2 servers restart, one at a time, to finish installing their security updates.',
      'The cluster software restarts on 3 servers, one at a time, to keep memory aside for the system.',
      'A change held for the window is applied.',
    ]);
  });
});
