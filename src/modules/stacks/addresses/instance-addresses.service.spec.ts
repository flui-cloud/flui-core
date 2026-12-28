jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jose', () => ({}));
// Nothing here asks a real name server: the gate that waits for one lets everything pass.
jest.mock('node:dns/promises', () => ({
  resolveNs: async () => {
    throw new Error('no network');
  },
}));

import { Logger } from '@nestjs/common';
import { TroubleError } from '../executor/executor-errors';
import { StackInstanceState as S } from '../core/stack-instance-state.core';
import { ZONE, addressesWorld } from '../testing/addresses-world';
import { codedWords } from '../testing/copy-note-words';

const MINUTE = 60_000;

describe('the addresses of a temporary instance', () => {
  beforeAll(() => Logger.overrideLogger(false));

  const hostsIn = (w: ReturnType<typeof addressesWorld>) =>
    Object.values(w.instance.addresses ?? {});

  describe('reserved', () => {
    it('one for each host of the stack, under the cluster, before anything of it exists', async () => {
      const w = addressesWorld();
      const given = await w.service.reserve(w.instance, w.snapshot);
      expect(Object.keys(given).sort()).toEqual([
        'admin.example.com',
        'shop.example.com',
      ]);
      expect(given['shop.example.com']).toMatch(
        /^web-[0-9a-f]{8}\.lab\.example\.org$/,
      );
      expect(given['admin.example.com']).toMatch(
        /^admin-[0-9a-f]{8}\.lab\.example\.org$/,
      );
      expect(w.timeline).toEqual([]);
      expect(await w.service.reserve(w.instance, w.snapshot)).toEqual(given);
    });

    it('stays the same when the cluster changes its zone, and when the pull request is opened again', async () => {
      const w = addressesWorld();
      const given = await w.service.reserve(w.instance, w.snapshot);
      const again = await w.service.foresee('c1', w.instance, w.snapshot);
      expect(again.addresses).toEqual(given);
      const other = await w.service.foresee(
        'c1',
        { stackId: 's1', originKey: 'github:shop#13' },
        w.snapshot,
      );
      expect(Object.values(other.addresses)).not.toEqual(Object.values(given));
      w.zones.splice(0, 1);
      expect(await w.service.reserve(w.instance, w.snapshot)).toEqual(given);
    });

    it('on a cluster without a zone, names its server', async () => {
      const w = addressesWorld();
      w.zones.splice(0, 1);
      const { addresses, noted } = await w.service.foresee(
        'c1',
        w.instance,
        w.snapshot,
      );
      expect(addresses['shop.example.com']).toMatch(
        /^web-[0-9a-f]{8}\.203-0-113-7\.nip\.io$/,
      );
      expect(noted[0].message).toContain('limited number');
    });

    it('says before it starts that nothing there can check who may open it', async () => {
      const w = addressesWorld();
      w.outside.relay = false;
      const { refused } = await w.service.foresee('c1', w.instance, w.snapshot);
      expect(refused).toEqual([
        {
          component: 'admin',
          field: 'public address',
          reason: expect.stringContaining('Install the Flui Auth Proxy'),
        },
      ]);
      await expect(w.service.reserve(w.instance, w.snapshot)).rejects.toThrow(
        'Install the Flui Auth Proxy',
      );
      expect(w.instance.addresses).toBeNull();
    });

    it('is not given to an instance that began to leave', async () => {
      const w = addressesWorld();
      w.instance.cleaningSince = new Date();
      await expect(w.service.reserve(w.instance, w.snapshot)).rejects.toThrow(
        'not wanted',
      );
    });

    it('says when every instance would spend a certificate of its own', async () => {
      const w = addressesWorld();
      const notes = async () =>
        codedWords(
          (await w.service.foresee('c1', w.instance, w.snapshot)).noted,
        );
      expect(await notes()).toEqual([]);
      w.outside.wildcard = false;
      expect(await notes()).toEqual([
        expect.stringContaining('certificate of its own'),
      ]);
    });
  });

  describe('published', () => {
    it('the rule first, then the route, then the name', async () => {
      const w = addressesWorld();
      expect(await w.pass()).toBeNull();
      const [web] = hostsIn(w).filter((h) => h.startsWith('web'));
      const name = web.replace(`.${ZONE}`, '');
      const own = w.endpointRows.find(
        (e) => e.fqdn === web && e.routePath === '/',
      );
      const prefix = own.id.split('-')[0];
      const order = [
        `Middleware flui-gw-${prefix}-sso`,
        `NetworkPolicy flui-published-${own.id}`,
        `Ingress web-c0d3x1-svc-${prefix}-ingress`,
      ].map((what) => w.timeline.indexOf(what));
      expect(order.every((at) => at >= 0)).toBe(true);
      expect(order).toEqual([...order].sort((a, b) => a - b));
      expect(w.timeline.indexOf(`record ${name}`)).toBeGreaterThan(
        w.timeline.findIndex((t) => t.startsWith('Ingress')),
      );
      expect(w.exposed).toEqual([]);
      expect(hostsIn(w).map(w.answersAt)).toEqual(['sign_in', 'sign_in']);
    });

    it('is recorded with its sign-in in one write, and keeps the limits of the original', async () => {
      const w = addressesWorld();
      await w.pass();
      expect(
        w.endpointRows.map((e) => [
          e.routePath,
          e.k8sServicePort,
          e.gatewayConfig,
        ]),
      ).toEqual([
        [
          '/api',
          3000,
          { path: '/api', auth: { sso: true, minRole: 'viewer' } },
        ],
        [
          '/',
          8080,
          {
            path: undefined,
            rateLimit: { average: 9 },
            auth: { sso: true, minRole: 'viewer' },
          },
        ],
        [
          '/',
          8080,
          { path: undefined, auth: { sso: true, minRole: 'viewer' } },
        ],
      ]);
      expect(w.endpointRows.map((e) => e.endpointType)).toEqual([
        'public',
        'public',
        'public',
      ]);
    });

    it('uses the certificate of the zone where there is one, and asks for one otherwise', async () => {
      const w = addressesWorld();
      await w.pass();
      const issuers = () =>
        [...w.things.values()]
          .filter((t) => t.kind === 'Ingress')
          .map((t) => t.metadata.annotations['cert-manager.io/cluster-issuer']);
      expect(issuers()).toEqual([undefined, undefined, undefined]);
      const alone = addressesWorld();
      alone.outside.wildcard = false;
      expect(await alone.pass()).toBeNull();
      const own = [...alone.things.values()].filter(
        (t) => t.kind === 'Ingress',
      );
      expect(
        own.map(
          (t) => t.metadata.annotations['cert-manager.io/cluster-issuer'],
        ),
      ).toEqual(Array(3).fill('letsencrypt-production'));
      expect(alone.exposed).toEqual([]);
    });

    it('is not ready without a valid certificate, and gives up saying so', async () => {
      const w = addressesWorld();
      w.outside.certificate = 'False';
      expect(await w.pass()).toContain('the certificate of web-');
      for (const row of w.endpointRows) {
        row.createdAt = new Date(Date.now() - 31 * MINUTE);
      }
      await expect(w.pass()).rejects.toThrow('taking too long');
      w.outside.certificate = 'True';
      expect(await w.pass()).toBeNull();
    });

    it('says that the authority refused, and keeps its answer for the log', async () => {
      const w = addressesWorld();
      w.outside.wildcard = false;
      w.outside.certificate = 'Failed';
      const failing = await w.pass().catch((e: Error) => e);
      expect(failing).toBeInstanceOf(TroubleError);
      expect((failing as Error).message).toMatch(
        /did not issue a certificate for .+ Flui asks again by itself/,
      );
      expect((failing as Error).message).not.toContain('ACME');
      expect(String((failing as TroubleError).cause)).toContain('ACME');
    });

    it('is not ready before a visitor gets the page to sign in', async () => {
      const w = addressesWorld();
      w.outside.proxy = false;
      expect(await w.pass()).toContain('an answer at web-');
      w.outside.proxy = true;
      expect(await w.pass()).toBeNull();
    });

    it('is not ready while the zone does not answer with the cluster', async () => {
      const w = addressesWorld();
      await w.pass();
      w.records.splice(0, w.records.length);
      expect(await w.pass()).toContain('the DNS record of');
    });

    it('stays closed when what checks the sign-in went away meanwhile', async () => {
      const w = addressesWorld();
      await w.service.reserve(w.instance, w.snapshot);
      w.outside.relay = false;
      await expect(w.pass()).rejects.toThrow('Install the Flui Auth Proxy');
      expect(w.timeline).toEqual([]);
      expect(w.endpointRows).toEqual([]);
    });

    it('is closed at once if it ever answers a stranger', async () => {
      const w = addressesWorld();
      await w.pass();
      for (const thing of w.things.values()) {
        if (thing.kind === 'Ingress') thing.metadata.annotations = {};
      }
      await expect(w.pass()).rejects.toThrow('without a sign-in');
      const [closed] = w.endpointRows.filter((e) => e.fqdn.startsWith('web'));
      expect(w.answersAt(closed.fqdn)).not.toBe('sign_in');
      expect(
        [...w.things.keys()].filter((k) =>
          k.includes(`${closed.id.split('-')[0]}-ingress`),
        ),
      ).toEqual([]);
    });

    it('is closed when its route lost the sign-in, though the application does not answer yet', async () => {
      const w = addressesWorld();
      await w.pass();
      for (const thing of w.things.values()) {
        if (thing.kind === 'Ingress') thing.metadata.annotations = {};
      }
      w.outside.proxy = false;
      await expect(w.pass()).rejects.toThrow('so it was closed');
      expect([...w.things.keys()].some((k) => k.includes('-ingress'))).toBe(
        false,
      );
      expect(w.endpointRows.every((e) => e.closedAt)).toBe(true);
    });

    describe('once closed for answering a stranger', () => {
      const closed = async () => {
        const w = addressesWorld();
        await w.pass();
        for (const thing of w.things.values()) {
          if (thing.kind === 'Ingress') thing.metadata.annotations = {};
        }
        await expect(w.pass()).rejects.toThrow('so it was closed');
        expect(w.endpointRows.every((e) => e.closedAt)).toBe(true);
        const [row] = w.endpointRows;
        const routes = () =>
          [...w.things.keys()].filter((k) =>
            k.includes(`${row.id.split('-')[0]}-ingress`),
          );
        w.exposed.splice(0, w.exposed.length);
        return { w, row, routes };
      };

      it('all of them at once, none is put back by what brings the routes up to date', async () => {
        const { w, row, routes } = await closed();
        await expect(w.reconciliation.reconcile(row.id)).rejects.toThrow(
          'stays closed',
        );
        await expect(
          w.reconciliation.prepareRouteOn(row.id, 'c1', null),
        ).rejects.toThrow('stays closed');
        expect(routes()).toEqual([]);
      });

      it('is published again, behind its sign-in, when the instance is tried again', async () => {
        const { w, row, routes } = await closed();
        expect(await w.pass()).toBeNull();
        expect(row.closedAt).toBeNull();
        expect(routes()).toHaveLength(1);
        expect(hostsIn(w).map(w.answersAt)).toEqual(['sign_in', 'sign_in']);
      });

      it('stays closed when whoever closed it stopped halfway', async () => {
        const w = addressesWorld();
        await w.pass();
        const [row] = w.endpointRows;
        row.closedAt = new Date();
        const at = w.timeline.length;
        expect(await w.pass()).toBeNull();
        const [first] = w.timeline.slice(at);
        expect(first).toMatch(/^no Ingress/);
        expect(w.exposed).toEqual([]);
      });
    });

    it('closes all of them before data of the original comes in, one half closed included', async () => {
      const w = addressesWorld();
      await w.pass();
      const [half] = w.endpointRows;
      half.closedAt = new Date();
      await w.service.close(w.instance);
      expect(w.endpointRows.every((e) => e.closedAt)).toBe(true);
      expect([...w.things.keys()].filter((k) => /-ingress/.test(k))).toEqual(
        [],
      );
      expect(await w.pass()).toBeNull();
      expect(hostsIn(w).map(w.answersAt)).toEqual(['sign_in', 'sign_in']);
      expect(w.exposed).toEqual([]);
    });

    describe('with only some addresses let in', () => {
      const filtered = () => {
        const w = addressesWorld();
        for (const { addresses } of w.snapshot.components) {
          for (const a of addresses) {
            a.gateway = { allowIps: ['198.51.100.0/24'] } as never;
          }
        }
        w.outside.filtered = true;
        return w;
      };

      it('is ready though Flui itself is turned away, and keeps the filter', async () => {
        const w = filtered();
        expect(await w.pass()).toBeNull();
        expect(
          w.endpointRows.every((e) => e.gatewayConfig.allowIps.length === 1),
        ).toBe(true);
      });

      it('is not when the filter is not there any more', async () => {
        const w = filtered();
        await w.pass();
        for (const thing of w.things.values()) {
          if (thing.kind === 'Middleware') delete thing.spec.ipAllowList;
        }
        expect(await w.pass()).toContain('an answer at');
      });

      it('is closed when its sign-in is not there any more, though nobody got in', async () => {
        const w = filtered();
        await w.pass();
        for (const thing of w.things.values()) {
          if (thing.kind === 'Middleware') delete thing.spec.forwardAuth;
        }
        await expect(w.pass()).rejects.toThrow('so it was closed');
        expect(w.endpointRows.every((e) => e.closedAt)).toBe(true);
      });

      it('is not when a refusal comes without a filter', async () => {
        const w = addressesWorld();
        w.outside.filtered = true;
        expect(await w.pass()).toContain('an answer at');
      });
    });

    it('does not repeat to people what a provider said', async () => {
      const w = addressesWorld();
      await w.service.reserve(w.instance, w.snapshot);
      await w.pass();
      for (const row of w.endpointRows)
        row.reconciliationStatus = 'DRIFT' as never;
      w.outside.clusterDown = true;
      const failing = await w.pass().catch((e: Error) => e);
      expect(failing).toBeInstanceOf(TroubleError);
      expect((failing as Error).message).toMatch(
        /could not be put in place yet/,
      );
      expect(String((failing as TroubleError).cause)).toContain('ECONNREFUSED');
    });

    it('is refused when its record lost the sign-in', async () => {
      const w = addressesWorld();
      await w.pass();
      w.endpointRows[0].gatewayConfig = null;
      await expect(w.pass()).rejects.toThrow('lost its sign-in');
      await expect(
        w.reconciliation.reconcile(w.endpointRows[0].id),
      ).rejects.toThrow('does not ask for a sign-in');
      expect(w.exposed).toEqual([]);
    });
  });

  describe('of others', () => {
    const permanent = (w: ReturnType<typeof addressesWorld>, fqdn: string) =>
      w.endpointRows.push({
        id: 'perm-e',
        applicationId: 'perm',
        clusterId: 'c1',
        fqdn,
        routePath: '/',
        gatewayConfig: null,
        createdAt: new Date(),
      } as never);

    it('an address of a permanent application is never taken nor changed', async () => {
      const w = addressesWorld();
      await w.service.reserve(w.instance, w.snapshot);
      const host = w.instance.addresses['shop.example.com'];
      permanent(w, host);
      const before = { ...w.endpointRows[0] };
      await expect(w.pass()).rejects.toThrow('already in use');
      expect(w.endpointRows).toEqual([before]);
      await w.remove();
      expect(w.endpointRows).toEqual([before]);
    });

    it('a record that leads elsewhere is left as it is', async () => {
      const w = addressesWorld();
      await w.service.reserve(w.instance, w.snapshot);
      const theirs = {
        recordId: 'x',
        name: w.instance.addresses['shop.example.com'].replace(`.${ZONE}`, ''),
        type: 'CNAME',
        value: 'elsewhere.example.net',
      };
      w.records.push(theirs);
      await expect(w.pass()).rejects.toThrow('somewhere else');
      expect(w.records).toEqual([theirs]);
      expect(await w.remove()).toEqual([]);
      expect(w.records).toEqual([theirs]);
    });

    it('waits while something on the cluster may still answer there', async () => {
      const w = addressesWorld();
      await w.service.reserve(w.instance, w.snapshot);
      w.outside.foreignHost = w.instance.addresses['shop.example.com'];
      const failing = await w.pass().catch((e: Error) => e);
      expect(failing).toBeInstanceOf(TroubleError);
      expect((failing as Error).message).not.toMatch(/Ingress|namespace/i);
      expect(w.endpointRows).toEqual([]);
    });
  });

  describe('opened again', () => {
    const next = (w: ReturnType<typeof addressesWorld>) => {
      const again = {
        ...w.instance,
        id: 'i2',
        code: 'zzzzz2',
        namespace: 'i-shop-zzzzz2',
        state: S.PREPARING,
        cleaningSince: null as Date | null,
        addresses: null as never,
      };
      w.instanceRows.rows.push(again);
      w.applications.push(...w.applicationsOf(again));
      Object.assign(w.instance, {
        state: S.REMOVING,
        cleaningSince: new Date(),
      });
      return again;
    };

    it('waits for the one before to let its address go, then answers at the same one', async () => {
      const w = addressesWorld();
      await w.pass();
      const before = hostsIn(w);
      const again = next(w);
      expect(await w.pass(again)).toContain(
        'which an earlier temporary instance still holds',
      );
      expect(
        w.endpointRows.every((e) => e.applicationId.startsWith('i1')),
      ).toBe(true);
      expect(await w.remove()).toEqual([]);
      // Its records are gone, and the instance is not off the books yet.
      expect(await w.pass(again)).toContain('still holds');
      w.instance.state = S.REMOVED;
      expect(await w.pass(again)).toBeNull();
      expect(Object.values(again.addresses)).toEqual(before);
      expect(before.map(w.answersAt)).toEqual(['sign_in', 'sign_in']);
      expect(w.exposed).toEqual([]);
    });

    it('a late round for the one before takes nothing from the one after', async () => {
      const w = addressesWorld();
      await w.pass();
      const again = next(w);
      await w.remove();
      w.instance.state = S.ABANDONED;
      expect(await w.pass(again)).toBeNull();
      const now = [w.records.length, w.things.size, w.endpointRows.length];
      expect(await w.remove()).toEqual([]);
      expect([w.records.length, w.things.size, w.endpointRows.length]).toEqual(
        now,
      );
    });
  });

  describe('removed', () => {
    it.each([true, false])(
      'leaves nothing of what was published (certificate of the zone: %s)',
      async (wildcard) => {
        const w = addressesWorld();
        w.outside.wildcard = wildcard;
        await w.pass();
        expect(w.records).toHaveLength(2);
        expect(await w.remove()).toEqual([]);
        expect([...w.things.keys()]).toEqual([]);
        expect(w.records).toEqual([]);
        expect(w.endpointRows).toEqual([]);
        expect(w.exposed).toEqual([]);
      },
    );

    it('finds a record by the address the instance was given, once everything else forgot it', async () => {
      const w = addressesWorld();
      await w.pass();
      w.endpointRows.splice(0, w.endpointRows.length);
      expect(await w.remove()).toEqual([]);
      expect(w.records).toEqual([]);
    });
  });

  it('killed at every call, goes on to the same end and is never open in between', async () => {
    const whole = addressesWorld();
    await whole.pass();
    const steps = whole.life.calls;
    expect(steps).toBeGreaterThan(30);
    const end = [...whole.things.keys()].sort();
    for (let at = 1; at <= steps; at++) {
      const w = addressesWorld();
      w.life.dieAt = at;
      await w.pass().catch(() => undefined);
      expect(w.life.dead).toBe(true);
      w.revive();
      let left = await w.pass();
      if (left) {
        w.revive();
        left = await w.pass();
      }
      expect([at, left]).toEqual([at, null]);
      expect(w.things.size).toBe(end.length);
      expect(w.records).toHaveLength(2);
      expect(w.endpointRows).toHaveLength(3);
      expect(w.exposed).toEqual([]);

      const cut = addressesWorld();
      cut.life.dieAt = at;
      await cut.pass().catch(() => undefined);
      cut.revive();
      expect(await cut.remove()).toEqual([]);
      expect([cut.things.size, cut.records, cut.endpointRows]).toEqual([
        0,
        [],
        [],
      ]);
      expect(cut.exposed).toEqual([]);
    }
  });
});
