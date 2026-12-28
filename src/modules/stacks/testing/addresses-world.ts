import { AppEndpointEntity } from '../../dns/entities/app-endpoint.entity';
import { AppEndpointReconciliationService } from '../../dns/services/app-endpoint-reconciliation.service';
import { AppEndpointService } from '../../dns/services/app-endpoint.service';
import { EndpointModeResolverService } from '../../dns/services/endpoint-mode-resolver.service';
import { GatewayMiddlewareCompilerService } from '../../dns/services/gateway-middleware-compiler.service';
import { recordsOf } from '../../dns/utils/dns-release.core';
import { MemoryRepository } from '../../sandbox/testing/memory-repository';
import { AcmeCertificateService } from '../../providers/services/acme-certificate.service';
import { InstanceAddressProbe } from '../addresses/instance-address.probe';
import { InstanceAddressesService } from '../addresses/instance-addresses.service';
import { InstanceRoutesService } from '../addresses/instance-routes.service';
import { StackInstanceState as S } from '../core/stack-instance-state.core';
import type { StackSnapshot } from '../core/stack-snapshot.core';
import { StackInstanceEntity } from '../entities/stack-instance.entity';
import { InstanceDnsCopies } from '../removal/instance-dns-copies';
import { InstanceAddressesRemoval } from '../removal/instance-addresses.removal';
import type { RemovalScope } from '../removal/removal-scope';
import { InstanceSpaceService } from '../services/instance-space.service';

type Row = Record<string, any>;

export const SERVER = '203.0.113.7';
export const ZONE = 'example.org';
const MIDDLEWARES = 'traefik.ingress.kubernetes.io/router.middlewares';

export class Died extends Error {}

const address = (host: string, more: Row = {}): Row => ({
  host,
  path: '/',
  type: 'public',
  certChallenge: 'http-01',
  hostnameMode: 'domain',
  port: 8080,
  gateway: null,
  ...more,
});

/** A site and its API on one host, and an administration page on another. */
const SNAPSHOT = {
  version: 1,
  components: [
    {
      name: 'api',
      label: 'api',
      addresses: [address('Shop.example.com', { path: '/api', port: 3000 })],
    },
    {
      name: 'web',
      label: 'web',
      addresses: [
        address('shop.example.com', { gateway: { rateLimit: { average: 9 } } }),
      ],
    },
    {
      name: 'admin',
      label: 'admin',
      addresses: [address('admin.example.com', { type: 'internal' })],
    },
    { name: 'db', label: 'db', addresses: [] },
  ],
} as unknown as StackSnapshot;

/**
 * The addresses of an instance with the real reconciler under them, over a
 * cluster and a DNS zone in memory. After every change to either, what a
 * visitor would get at each name is worked out as the proxy does.
 */
export function addressesWorld() {
  const snapshot = structuredClone(SNAPSHOT);
  const life = { calls: 0, dieAt: 0, dead: false };
  const timeline: string[] = [];
  const things = new Map<string, Row>();
  const records: Row[] = [];
  /** Every moment a host answered a stranger. */
  const exposed: string[] = [];
  const outside = {
    relay: true,
    wildcard: true,
    certificate: 'True' as 'True' | 'False' | 'Failed',
    proxy: true,
    foreignHost: null as string | null,
    dnsDown: false,
    clusterDown: false,
    /** Whoever asks from where Flui is gets a refusal. */
    filtered: false,
  };

  const key = (kind: string, ns: string, name: string) =>
    `${kind}/${ns}/${name}`;
  const answersAt = (host: string): 'nothing' | 'sign_in' | 'open' => {
    const routes = [...things.values()].filter(
      (t) => t.kind === 'Ingress' && t.spec.rules[0].host === host,
    );
    if (!routes.length) return 'nothing';
    const each = routes.map((route) => {
      const refs = String(route.metadata.annotations?.[MIDDLEWARES] ?? '')
        .split(',')
        .filter(Boolean);
      const found = refs.map((ref) =>
        [...things.values()].find(
          (t) =>
            t.kind === 'Middleware' &&
            ref === `${t.metadata.namespace}-${t.metadata.name}@kubernetescrd`,
        ),
      );
      if (found.some((m) => !m)) return 'nothing' as const;
      return found.some((m) => m.spec.forwardAuth) ? 'sign_in' : 'open';
    });
    return each.includes('open') ? 'open' : (each[0] as 'nothing' | 'sign_in');
  };
  const changed = (what: string) => {
    timeline.push(what);
    for (const thing of things.values()) {
      if (thing.kind !== 'Ingress') continue;
      const { host } = thing.spec.rules[0];
      if (answersAt(host) === 'open') exposed.push(`${host} after ${what}`);
    }
  };
  /** Everything that writes something: where a worker can die, before it and after it. */
  const mortal = <T extends object>(target: T, methods: string[]): T =>
    new Proxy(target, {
      get(on, name) {
        const value: unknown = Reflect.get(on, name, on);
        if (typeof value !== 'function' || !methods.includes(String(name))) {
          return value;
        }
        return async (...args: unknown[]) => {
          if (life.dead) throw new Died();
          const die = () => {
            if (++life.calls !== life.dieAt) return;
            life.dead = true;
            throw new Died();
          };
          die();
          const answer = await value.apply(on, args);
          die();
          return answer;
        };
      },
    });

  const cluster: Row = {
    id: 'c1',
    name: 'lab',
    clusterType: 'workload',
    kubeconfigEncrypted: 'sealed',
    masterIpAddress: SERVER,
    metadata: {},
    nodes: [],
  };
  const zone: Row = {
    id: 'cz1',
    clusterId: 'c1',
    certificateProvider: 'lets_encrypt',
    dnsZone: {
      id: 'z1',
      zoneName: ZONE,
      providerZoneId: 'pz1',
      recordTtlSeconds: 300,
    },
  };
  const zones: Row[] = [zone];
  const instance: Row = {
    id: 'i1',
    code: 'c0d3x1',
    stackId: 's1',
    originKey: 'github:shop#12',
    clusterId: 'c1',
    projectId: 'p1',
    namespace: 'i-shop-c0d3x1',
    state: S.PREPARING,
    cleaningSince: null,
    remains: [],
    addresses: null,
  };
  const applicationsOf = (of: Row): Row[] =>
    ['api', 'web', 'admin', 'db'].map((name) => ({
      id: `${of.id}-${name}`,
      name,
      componentName: name,
      slug: `${name}-${of.code}`,
      clusterId: of.clusterId,
      projectId: of.projectId,
      stackInstanceId: of.id,
      k8sNamespace: of.namespace,
      port: 8080,
      metadata: {},
    }));
  const applications = [
    ...applicationsOf(instance),
    { id: 'perm', name: 'shop', stackInstanceId: null, projectId: 'p1' },
  ] as Row[];

  const instanceRows = new MemoryRepository<Row>([instance]);
  const clusterRows = new MemoryRepository<Row>([cluster]);
  class Endpoints extends MemoryRepository<Row> {
    private n = 0;
    async find(query: never) {
      const { application, ...where } = (query as Row)?.where ?? {};
      const rows = await super.find({ ...(query as Row), where } as never);
      return rows
        .map((row) => ({
          ...row,
          cluster,
          application:
            applications.find((a) => a.id === row.applicationId) ?? null,
          clusterDnsZone:
            zones.find((z) => z.id === row.clusterDnsZoneId) ?? null,
        }))
        .filter((row) =>
          Object.entries(application ?? {}).every(
            ([key, value]) => (row.application as Row)?.[key] === value,
          ),
        );
    }
    async save(row: Row) {
      const known = this.rows.find((r) => r.id === row.id);
      const { cluster: _c, application: _a, clusterDnsZone: _z, ...own } = row;
      Object.assign(known, own, { updatedAt: new Date() });
      return row;
    }
    remove = async (row: Row) => {
      this.rows.splice(
        this.rows.findIndex((r) => r.id === row.id),
        1,
      );
    };
    insert = async (row: Row) => {
      if (
        this.rows.some(
          (r) => r.fqdn === row.fqdn && r.routePath === row.routePath,
        )
      ) {
        throw new Error('duplicate');
      }
      const id = `e${++this.n}aaaaa-0000-4000-8000-00000000000${this.n}`;
      const now = new Date();
      this.rows.push({
        dnsHeldBy: null,
        id,
        createdAt: now,
        updatedAt: now,
        ...row,
      });
    };
  }
  const endpointRows = new Endpoints();
  const manager = {
    findOne: async (_e: unknown, q: never) => instanceRows.findOne(q),
    insert: async (_e: unknown, row: Row) => endpointRows.insert(row),
  };
  Object.assign(endpointRows, {
    manager: { transaction: (work: (m: unknown) => unknown) => work(manager) },
  });

  const kubernetes = mortal(
    {
      patchKubeconfigServer: (k: string) => k,
      applyManifest: async (_k: string, text: string) => {
        if (outside.clusterDown) throw new Error('connect ECONNREFUSED');
        const thing = JSON.parse(text, (_n, v) => (v === null ? undefined : v));
        const { name, namespace } = thing.metadata;
        things.set(key(thing.kind, namespace, name), thing);
        changed(`${thing.kind} ${name}`);
      },
      getResource: async (
        _k: string,
        kind: string,
        name: string,
        ns: string,
      ) => {
        const found = things.get(key(kind, ns, name)) ?? null;
        if (kind !== 'Certificate') return found;
        const wanted = [...things.values()].some(
          (t) =>
            t.kind === 'Ingress' &&
            t.metadata.annotations['cert-manager.io/cluster-issuer'] &&
            t.spec.tls?.[0].secretName === name,
        );
        if (!wanted) return null;
        const status = outside.certificate === 'True' ? 'True' : 'False';
        const reason = outside.certificate === 'Failed' ? 'Failed' : 'Pending';
        return {
          status: {
            conditions: [
              { type: 'Ready', status, reason, message: 'ACME order 42: rate' },
              ...(reason === 'Failed'
                ? [{ type: 'Issuing', status: 'False', reason: 'Failed' }]
                : [{ type: 'Issuing', status: 'True' }]),
            ],
          },
        };
      },
      deleteResource: async (
        _k: string,
        kind: string,
        name: string,
        ns: string,
      ) => {
        if (things.delete(key(kind, ns, name))) changed(`no ${kind} ${name}`);
      },
      listResourcesByLabel: async (_k: string, kind: string, ns: string) =>
        [...things.values()].filter(
          (t) => t.kind === kind && t.metadata.namespace === ns,
        ),
      listResourcesOrThrow: async (
        _k: string,
        kind: string,
        label: string,
        ns: string,
      ) => {
        const [name, value] = label.split('=');
        return [...things.values()].filter(
          (t) =>
            t.kind === kind &&
            t.metadata.namespace === ns &&
            t.metadata.labels[name] === value,
        );
      },
      listCrdResources: async (_k: string, kind: string) =>
        [...things.values()].filter((t) => t.kind === kind),
      readObject: async () => null as Row | null,
    },
    ['applyManifest', 'deleteResource'],
  );
  let serial = 0;
  const provider = mortal(
    {
      listRecords: async () => {
        if (outside.dnsDown)
          throw new Error('The DNS provider does not answer');
        return records.map((r) => ({ ...r }));
      },
      setRecordValues: async ({ name, type, values, ttl, labels }: Row) => {
        const others = records.filter(
          (r) => r.name !== name || r.type !== type,
        );
        const made = values.map((value: string) => ({
          recordId: `r${++serial}`,
          name,
          type,
          value,
          ttl,
          labels,
        }));
        records.splice(0, records.length, ...others, ...made);
        changed(`record ${name}`);
        return made;
      },
      deleteRecord: async (_z: string, recordId: string) => {
        const at = records.findIndex((r) => r.recordId === recordId);
        if (at >= 0) changed(`no record ${records.splice(at, 1)[0].name}`);
      },
    },
    ['setRecordValues', 'deleteRecord'],
  );
  const providers = {
    forZoneOrFail: () => provider,
    getDnsProviderOrFail: () => provider,
  };

  const inZone = async (_c: string, fqdn: string) =>
    zones.find((z) => fqdn.endsWith(`.${z.dnsZone.zoneName}`)) ?? null;
  const zoneService = {
    getZoneAssignment: async () => zones[0] ?? null,
    getZoneForFqdn: inZone,
    getIssuers: async () => [
      { name: 'letsencrypt-production', ready: true },
      { name: 'letsencrypt-production-wildcard', ready: outside.wildcard },
    ],
    resolveWildcardIssuer: async () =>
      outside.wildcard ? { certificateProvider: 'lets_encrypt' } : null,
  };
  const wildcard = {
    isEnabled: () => true,
    ensureForEndpoint: async () =>
      outside.wildcard
        ? {
            wildcardCertificateId: 'w1',
            tlsSecretName: 'wildcard-tls',
            ready: true,
          }
        : null,
    getMasterCertificateName: () => 'wildcard',
  };
  const endpoints = new AppEndpointService(
    endpointRows as never,
    clusterRows as never,
    {} as never,
    new MemoryRepository(applications) as never,
    {} as never,
    kubernetes as never,
    { decrypt: (v: string) => v } as never,
    zoneService as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
  const spaces = Object.assign(Object.create(InstanceSpaceService.prototype), {
    k8s: kubernetes,
    instances: instanceRows,
    applications: Object.assign(new MemoryRepository(applications), {
      manager: {
        exists: async (_e: unknown, q: never) => endpointRows.exists(q),
      },
    }),
  }) as InstanceSpaceService;
  const reconciliation = new AppEndpointReconciliationService(
    clusterRows as never,
    kubernetes as never,
    { decrypt: (v: string) => v } as never,
    providers as never,
    new AcmeCertificateService(),
    mortal(endpoints, [
      'updateReconciliationStatus',
      'markReconciliationComplete',
      'setWildcardBinding',
    ]),
    zoneService as never,
    {
      findRunningForCluster: async () => (outside.relay ? {} : null),
    } as never,
    wildcard as never,
    {} as never,
    { emitEndpointCertStatus: () => undefined } as never,
    {
      fanOutRecordToReplicas: async () => undefined,
      fanOutDeleteToReplicas: async () => undefined,
    } as never,
    new GatewayMiddlewareCompilerService(),
    { exists: async () => false } as never,
    { ensure: async () => undefined } as never,
    spaces,
  );
  // One certificate for the zone: read from the same switch as the others.
  Object.assign(reconciliation, {
    getWildcardCertificateStatus: async () => ({
      status: outside.certificate === 'True' ? 'valid' : 'issuing',
      message: null,
    }),
    resolveWildcardEndpointStatus: async () => 'valid',
  });

  const asked: string[] = [];
  const probe = {
    ask: async ({ host }: Row) => {
      asked.push(host);
      const got = outside.proxy ? answersAt(host) : 'nothing';
      return {
        got: outside.filtered ? 'refused' : got === 'nothing' ? 'none' : got,
        certificate: outside.certificate === 'True',
      };
    },
  } as unknown as InstanceAddressProbe;
  const routes = new InstanceRoutesService(
    mortal(endpointRows, []) as never,
    {
      assertClaimable: async (_c: unknown, _n: string, host: string) => {
        if (host !== outside.foreignHost) return;
        const { ConflictException } = await import('@nestjs/common');
        throw new ConflictException('Host is already served by Ingress a/b');
      },
    } as never,
    providers as never,
    kubernetes as never,
    { decrypt: (v: string) => v } as never,
  );
  const make = () =>
    new InstanceAddressesService(
      mortal(instanceRows, ['update']) as never,
      clusterRows as never,
      { sealedOf: async () => ({ snapshotSealed: 'sealed' }) } as never,
      { decrypt: () => JSON.stringify(snapshot) } as never,
      mortal(routes, ['record']),
      endpoints,
      reconciliation,
      zoneService as never,
      new EndpointModeResolverService(),
      { isEnabled: () => true } as never,
      probe,
    );
  const service = make();
  const removal = new InstanceAddressesRemoval(
    endpointRows as never,
    new MemoryRepository(zones.map((z) => z.dnsZone)) as never,
    new MemoryRepository(zones) as never,
    endpoints,
    reconciliation,
    providers as never,
    new InstanceDnsCopies(
      new MemoryRepository([]) as never,
      providers as never,
    ),
  );

  return {
    life,
    timeline,
    things,
    records,
    exposed,
    outside,
    cluster,
    zones,
    snapshot,
    instance: instance as StackInstanceEntity & Row,
    instanceRows,
    endpointRows: endpointRows.rows as Array<AppEndpointEntity & Row>,
    applications,
    applicationsOf,
    asked,
    answersAt,
    service,
    reconciliation,
    leadsHere: recordsOf(cluster as never),
    /** What the executor does with it at one pass. */
    pass: async (of: Row = instance): Promise<string | null> => {
      await service.reserve(of as never, snapshot);
      return service.publish(of as never, applicationsOf(of) as never);
    },
    remove: async (of: Row = instance) => {
      const scope = {
        instance: of,
        cluster,
        clusterGone: false,
        applications: applicationsOf(of),
      } as unknown as RemovalScope;
      return [
        ...(await removal.clear(scope)),
        ...(await removal.offTheBooks({ ...scope, applications: [] })),
      ];
    },
    /** The process comes back; what a dead one was reconciling is taken over once it is old enough. */
    revive: () => {
      Object.assign(life, { dead: false, dieAt: 0 });
      for (const row of endpointRows.rows) row.updatedAt = new Date(0);
    },
  };
}

export type AddressesWorld = ReturnType<typeof addressesWorld>;
