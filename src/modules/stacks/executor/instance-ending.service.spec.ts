jest.mock('../../observability/services/alert-events.service', () => ({
  AlertEventsService: class {},
}));
jest.mock('../../observability/services/alert-routing.service', () => ({
  AlertRoutingService: class {},
}));

import { AlertEventsService } from '../../observability/services/alert-events.service';
import { InstanceEndingService, noticeAt } from './instance-ending.service';

const HOUR = 3_600_000;
const NOW = new Date('2026-01-10T12:00:00Z');
const inHours = (hours: number) => new Date(NOW.getTime() + hours * HOUR);

function harness() {
  const open = new Map<string, Date>();
  const rung: Array<{ to: string; summary: string }> = [];
  const events = {
    openEpisodes: async () => new Map(open),
    record: async ([alert]: any[]) => {
      if (alert.status === 'resolved') {
        open.delete(alert.fingerprint);
        return [{ kind: 'resolved', event: alert }];
      }
      open.set(alert.fingerprint, alert.startsAt);
      return [{ kind: 'fired', event: alert }];
    },
  };
  const routing = {
    deliver: async (_kind: string, event: any, to: any) =>
      void rung.push({
        to: to.ownerUserId,
        summary: event.annotations.summary,
      }),
  };
  const service = new InstanceEndingService({
    get: (type: unknown) => (type === AlertEventsService ? events : routing),
  } as never);
  const instance = (more: object = {}) =>
    ({
      id: 'i1',
      code: 'k3x9q2',
      origin: { via: 'cli' },
      requestedBy: 'ann',
      createdAt: inHours(-72),
      expiresAt: inHours(20),
      ...more,
    }) as never;
  return { open, rung, service, instance };
}

describe('telling that a temporary instance ends', () => {
  it('is a day before, or the last quarter of a short life', () => {
    const life = (hours: number) => ({
      createdAt: NOW,
      expiresAt: inHours(hours),
    });
    expect(noticeAt(life(120))).toEqual(inHours(96));
    expect(noticeAt(life(4))).toEqual(inHours(3));
  });

  it('tells whoever asked for it once, and again for the end it is extended to', async () => {
    const h = harness();
    await h.service.tell([h.instance({ expiresAt: inHours(40) })], NOW);
    expect(h.rung).toEqual([]);
    await h.service.tell([h.instance()], NOW);
    await h.service.tell([h.instance()], NOW);
    expect(h.rung).toHaveLength(1);
    expect(h.rung[0].to).toBe('ann');
    expect(h.rung[0].summary).toContain('2026-01-11 08:00 UTC');

    const later = h.instance({ expiresAt: inHours(50) });
    await h.service.tell([later], NOW);
    expect(h.open.size).toBe(0);
    expect(h.rung).toHaveLength(1);
    await h.service.tell([later], inHours(30));
    expect(h.rung).toHaveLength(2);
    await h.service.tell([], inHours(50));
    expect(h.open.size).toBe(0);
    expect(h.rung).toHaveLength(2);
  });

  it('goes by the closed pull request when that ends it earlier, and says what keeps it', async () => {
    const h = harness();
    const pull = h.instance({ expiresAt: inHours(300) });
    const earlier = new Map([['i1', inHours(24)]]);
    await h.service.tell([pull], NOW, earlier);
    await h.service.tell([pull], NOW, earlier);
    expect(h.rung).toHaveLength(1);
    expect(h.rung[0].summary).toContain('2026-01-11 12:00 UTC');
    expect(h.rung[0].summary).toMatch(/pull request.*is closed.*Reopen/);
    expect(h.rung[0].summary).not.toContain('Extend');
    await h.service.tell([pull], NOW);
    expect([h.open.size, h.rung.length]).toEqual([0, 1]);
    await h.service.tell([pull], NOW, new Map([['i1', inHours(-1)]]));
    expect(h.rung).toHaveLength(1);
    const same = new Map([['i1', inHours(20)]]);
    await h.service.tell([h.instance()], NOW, same);
    expect(h.rung.at(-1).summary).toContain('Extend');
  });

  it('tells nobody about what no person asked for', async () => {
    const h = harness();
    await h.service.tell([h.instance({ requestedBy: null })], NOW);
    expect(h.rung).toEqual([]);
  });
});
