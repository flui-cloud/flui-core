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
import { addressesOutside } from './addresses-outside';

export { Died } from './addresses-outside';

type Row = Record<string, any>;

export const SERVER = '203.0.113.7';
export const ZONE = 'example.org';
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
  const {
    life,
    timeline,
    things,
    records,
    exposed,
    outside,
    answersAt,
    mortal,
    kubernetes,
    provider,
  } = addressesOutside();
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
      const heard = got === 'nothing' ? 'none' : got;
      return {
        got: outside.filtered ? 'refused' : heard,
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
