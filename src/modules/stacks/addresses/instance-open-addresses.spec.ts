jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jose', () => ({}));
// Nothing here asks a real name server: the gate that waits for one lets everything pass.
jest.mock('node:dns/promises', () => ({
  resolveNs: async () => {
    throw new Error('no network');
  },
}));

import { Logger } from '@nestjs/common';
import { InstanceSettings } from '../core/instance-settings.core';
import { AddressesWorld, addressesWorld } from '../testing/addresses-world';
import { openedAs, routesOf } from './instance-addresses.core';

const OPEN: InstanceSettings = { signIn: false };
const hostsIn = (w: AddressesWorld) =>
  Object.values(w.instance.addresses ?? {});
const hosts = (w: AddressesWorld) => hostsIn(w).map(w.answersAt);
const made = (settings: InstanceSettings | null, more: object = {}) => {
  const w = addressesWorld();
  Object.assign(w.instance, { settings, realData: null, origin: {}, ...more });
  return w;
};

beforeAll(() => Logger.overrideLogger(false));

describe('an instance made to be open to anybody', () => {
  it('is published without a sign-in, with the other rules of the original', async () => {
    const w = made(OPEN);
    expect(await w.pass()).toBeNull();
    expect(hosts(w)).toEqual(['open', 'open']);
    expect(w.endpointRows.map((e) => e.gatewayConfig)).toEqual([
      { path: '/api' },
      { rateLimit: { average: 9 } },
      {},
    ]);
    expect(await w.pass()).toBeNull();
    expect(w.endpointRows.some((e) => e.closedAt)).toBe(false);
  });

  it('loses nothing of a filter on who may come', () => {
    expect(
      openedAs(
        {
          allowIps: ['198.51.100.0/24'],
          auth: { sso: true, minRole: 'admin' },
        } as never,
        '/',
      ),
    ).toEqual({ allowIps: ['198.51.100.0/24'] });
  });

  it('is still closed where an address with a sign-in of its own lost it', async () => {
    const w = made(OPEN);
    await w.pass();
    const [own] = w.endpointRows;
    own.gatewayConfig = {
      path: '/api',
      auth: { sso: true, minRole: 'viewer' },
    } as never;
    own.reconciliationStatus = 'IN_SYNC' as never;
    await expect(w.pass()).rejects.toThrow('so it was closed');
    expect(own.closedAt).toBeTruthy();
    expect(w.endpointRows.filter((e) => e.closedAt)).toEqual([own]);
  });

  it('is not ready while its route is not on the cluster', async () => {
    const w = made(OPEN);
    await w.pass();
    for (const [key, thing] of w.things) {
      if (thing.kind === 'Ingress') w.things.delete(key);
    }
    expect(await w.pass()).not.toBeNull();
  });
});

describe('one that nobody asked to be open', () => {
  const others: Array<[string, InstanceSettings | null, object]> = [
    ['with nothing chosen', null, {}],
    ['with only its network chosen', { network: { mode: 'open' } }, {}],
    [
      'whose record says something that is not false',
      { signIn: null as never },
      {},
    ],
    ['with data of the original in it', OPEN, { realData: { by: 'u1' } }],
    [
      'of the code of another repository',
      OPEN,
      { origin: { via: 'pull_request', pullRequest: { fork: true } } },
    ],
  ];

  it.each(others)('%s asks for a sign-in', async (_name, settings, more) => {
    const w = made(settings, more);
    expect(await w.pass()).toBeNull();
    expect(hosts(w)).toEqual(['sign_in', 'sign_in']);
    expect(w.exposed).toEqual([]);
  });

  it.each(others)(
    '%s is never open, wherever the work stops and starts again',
    async (_name, settings, more) => {
      let stopped = 0;
      for (let dieAt = 1; dieAt < 120; dieAt++) {
        const w = made(settings, more);
        w.life.dieAt = dieAt;
        const died = await w.pass().then(
          () => false,
          () => true,
        );
        if (!died) break;
        stopped++;
        expect(w.exposed).toEqual([]);
        w.revive();
        await w.pass().catch(() => undefined);
        w.revive();
        await w.pass();
        expect(w.exposed).toEqual([]);
        expect(hosts(w)).toEqual(['sign_in', 'sign_in']);
      }
      expect(stopped).toBeGreaterThan(20);
    },
  );

  it('is not published when its row lost the sign-in, tried again or not', async () => {
    const w = made(null);
    await w.service.reserve(w.instance, w.snapshot);
    w.life.dieAt = 4;
    await w.pass().catch(() => undefined);
    w.revive();
    expect(w.endpointRows).not.toEqual([]);
    for (const row of w.endpointRows) row.gatewayConfig = {} as never;
    for (let times = 0; times < 3; times++) {
      await expect(w.pass()).rejects.toThrow('lost its sign-in');
      await expect(
        w.reconciliation.reconcile(w.endpointRows[0].id),
      ).rejects.toThrow('does not ask for a sign-in');
    }
    expect(w.exposed).toEqual([]);
  });

  it('is closed by the look taken every minute when its route lost the sign-in', async () => {
    const w = made({ network: { mode: 'closed' } });
    await w.pass();
    for (const thing of w.things.values()) {
      if (thing.kind === 'Ingress') thing.metadata.annotations = {};
    }
    await expect(w.pass()).rejects.toThrow('so it was closed');
    expect(w.endpointRows.every((e) => e.closedAt)).toBe(true);
  });

  it('goes by its record, not by the copy whoever publishes it has at hand', async () => {
    const w = made(null);
    const stale = { ...w.instance, settings: OPEN };
    expect(await w.pass(stale)).toBeNull();
    expect(w.exposed).toEqual([]);
    expect(w.endpointRows.every((e) => e.gatewayConfig?.auth?.sso)).toBe(true);
  });

  it('gets no route recorded without a sign-in, whoever asks', async () => {
    const w = made(null);
    const addresses = await w.service.reserve(w.instance, w.snapshot);
    const [route] = routesOf(w.snapshot, addresses, true);
    const { routes } = w.service as unknown as {
      routes: { record: (of: object) => Promise<unknown> };
    };
    const record = () =>
      routes.record({
        instance: w.instance,
        cluster: w.cluster,
        application: w.applicationsOf(w.instance)[0],
        route,
        zone: w.zones[0],
        sharedCertificate: true,
      });
    await expect(record()).rejects.toThrow('nobody asked for that');
    expect(w.endpointRows).toEqual([]);
    w.instance.settings = OPEN;
    await record();
    expect(w.endpointRows).toHaveLength(1);
  });
});
