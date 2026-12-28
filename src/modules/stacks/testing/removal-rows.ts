import { CatalogInstallStatus } from '../../catalog/enums/catalog-install-status.enum';
import { MemoryRepository } from '../../sandbox/testing/memory-repository';
import { StackInstanceState as S } from '../core/stack-instance-state.core';

export const ID = {
  instance: '10000000-0000-4000-8000-000000000001',
  cluster: '10000000-0000-4000-8000-000000000002',
  zone: '10000000-0000-4000-8000-000000000003',
  web: '10000000-0000-4000-8000-000000000011',
  db: '10000000-0000-4000-8000-000000000012',
  dbInstall: '10000000-0000-4000-8000-000000000013',
  shared: '10000000-0000-4000-8000-000000000021',
  owner: '10000000-0000-4000-8000-000000000031',
};
export const CODE = 'k3x9q2';
export const SPACE = `i-shop-${CODE}`;
export const ADDRESS = '203.0.113.7';

export type Row = Record<string, any>;
export type Table = MemoryRepository<Row> & Record<string, any>;

/** The tables of an instance with a web application and a database, beside a permanent application. */
export function removalRows(tables?: Record<string, Table>) {
  const table = (name: string, rows: Row[]): Table =>
    tables?.[name] ?? (new MemoryRepository<Row>(rows) as Table);
  const place = { clusterId: ID.cluster, k8sNamespace: SPACE };
  const app = (id: string, name: string, more: Row = {}): Row => ({
    id,
    name,
    slug: `${name}-${CODE}`,
    componentName: name,
    status: 'running',
    kind: 'APPLICATION',
    stackInstanceId: ID.instance,
    metadata: {},
    labels: {},
    systemProtected: false,
    imageRegistryHost: 'registry.example.com',
    sourceConfig: { repositoryId: ID.owner },
    createdAt: new Date(),
    deletedAt: null,
    userId: ID.owner,
    ...place,
    ...more,
  });
  const rows = {
    instances: table('instances', [
      {
        id: ID.instance,
        code: CODE,
        stackId: null,
        clusterId: ID.cluster,
        projectId: ID.owner,
        namespace: SPACE,
        state: S.REMOVING,
        generation: 2,
        requestedBy: null,
        dependencyChoices: [{ name: 'mail', address: 'smtp://u:p@mail' }],
        remains: [],
        lockToken: null,
        lockExpiresAt: null,
        cleaningSince: new Date(),
        updatedAt: new Date(),
        lastError: null,
      },
    ]),
    clusters: table('clusters', [
      {
        id: ID.cluster,
        name: 'prod',
        status: 'ready',
        deletedAt: null,
        kubeconfigEncrypted: 'sealed',
        masterIpAddress: ADDRESS,
        nodes: [],
        metadata: {},
      },
    ]),
    applications: table('applications', [
      app(ID.web, 'web'),
      app(ID.db, 'db', {
        kind: 'DATABASE',
        metadata: { catalogInstallId: ID.dbInstall },
        labels: { 'flui.cloud/catalog-install': ID.dbInstall },
      }),
      app(ID.shared, 'auth', {
        slug: 'auth',
        componentName: null,
        stackInstanceId: null,
        k8sNamespace: 'p-shop',
      }),
    ]),
    installs: table('installs', [
      {
        id: ID.dbInstall,
        displayName: 'PostgreSQL',
        componentName: 'db',
        stackInstanceId: ID.instance,
        clusterId: ID.cluster,
        applicationIds: [ID.db],
        status: CatalogInstallStatus.RUNNING,
        deletedAt: null,
      },
    ]),
    builds: table('builds', [
      build('b1', ID.web, 'BUILDING', { externalRunId: '1' }),
      build('b2', ID.shared, 'BUILDING', { externalRunId: '2' }),
    ]),
    keys: table('keys', [
      { id: 'k1', revoked: false, applicationIds: [ID.web], projectIds: null },
      {
        id: 'k2',
        revoked: false,
        applicationIds: [ID.web, ID.shared],
        projectIds: null,
      },
    ]),
    grants: table('grants', [
      {
        id: 'g1',
        scopeType: 'selector',
        selector: { slugs: [`web-${CODE}`] },
      },
      {
        id: 'g2',
        scopeType: 'selector',
        selector: { slugs: [`web-${CODE}`, 'auth'] },
      },
    ]),
    shares: table('shares', [{ id: 's1', appId: ID.db, revokedAt: null }]),
    endpoints: table('endpoints', [
      {
        id: 'e1',
        applicationId: ID.web,
        fqdn: `web-${CODE}.shop.example`,
        dnsRecordType: 'A',
        ...place,
      },
    ]),
    zones: table('zones', [
      { id: ID.zone, zoneName: 'shop.example', providerZoneId: 'z' },
    ]),
    assignments: table('assignments', []),
    replicas: table('replicas', []),
    artifacts: table('artifacts', []),
  };
  if (!tables?.assignments) {
    rows.assignments.rows.push({
      id: 'a1',
      clusterId: ID.cluster,
      dnsZone: rows.zones.rows[0],
    });
  }

  return rows;
}

export type RemovalRows = ReturnType<typeof removalRows>;

function build(id: string, applicationId: string, status: string, more: Row) {
  return {
    id,
    applicationId,
    status,
    provider: 'GITHUB_ACTIONS',
    createdAt: new Date(),
    ...more,
  };
}
