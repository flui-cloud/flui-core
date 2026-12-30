import { NotFoundException } from '@nestjs/common';
import { recordsOf } from '../../dns/utils/dns-release.core';
import { INSTANCE_LABEL } from '../../infrastructure/egress/egress-policy.core';
import {
  ADDRESS,
  CODE,
  ID,
  type RemovalRows,
  type Row,
  SPACE,
} from './removal-rows';

export interface Thing {
  kind: string;
  metadata: Row;
  spec?: Row;
  status?: Row;
}

/** What a program says of something that does not answer: never for people. */
export const RAW = 'connect ETIMEDOUT 10.0.0.4:6443';

/** What there is outside the database of Flui, and who is asked to remove it. */
export function outsideWorld(rows: RemovalRows) {
  const labelled = {
    'managed-by': 'flui-cloud',
    'flui-cluster-id': ID.cluster,
  };
  const record = (name: string, more: Row = {}): Row => ({
    recordId: `r-${name}`,
    name,
    type: 'A',
    value: ADDRESS,
    labels: labelled,
    ...more,
  });
  const outside = {
    /** On the cluster. */
    things: [
      thing('Namespace', SPACE, undefined, {
        [INSTANCE_LABEL]: ID.instance,
      }),
      thing('Namespace', 'p-shop'),
      thing('Deployment', 'web', SPACE, { 'flui-app-id': ID.web }),
      thing('PersistentVolumeClaim', 'data-db-0', SPACE, {
        'flui-app-id': ID.db,
      }),
      thing('Deployment', 'auth', 'p-shop', { 'flui-app-id': ID.shared }),
      volume('pv-1', SPACE, 'Delete'),
      volume('pv-2', 'p-shop', 'Delete'),
    ] as Thing[],
    records: [record(`web-${CODE}`), record('auth')],
    /** At another provider, where the zone has a copy. */
    copies: [] as Row[],
    /** Something of the original is stopped for its copy, and does not start again yet. */
    isOriginalStopped: false,
    clients: new Set([ID.web, ID.shared]),
    /** Clients that installs from the catalog sign in with. */
    installClients: new Set<string>(),
    accounts: new Set([ID.web, ID.shared]),
    images: new Set([ID.web, ID.shared]),
    credentials: new Set([ID.web, ID.db, ID.shared]),
    runs: new Set(['1', '2']),
    /** What does not answer, or refuses. */
    down: new Set<
      'cluster' | 'dns' | 'copy' | 'identity' | 'messages' | 'images' | 'github'
    >(),
    /** Kinds the cluster never finishes removing. */
    stuck: new Set<string>(),
    /** Where the identity service is. */
    identity: 'there' as 'there' | 'gone' | 'lost',
    /** Every service Flui was allowed to take along. */
    allowed: [] as string[][],
  };
  type Service = Parameters<typeof outside.down.add>[0];
  const answering = (what: Service) => {
    if (outside.down.has(what)) throw new Error(`${RAW} (${what})`);
  };

  const kubernetes = {
    getResource: async (_k: string, kind: string, name: string) => {
      answering('cluster');
      return outside.things.find(
        (t) => t.kind === kind && t.metadata.name === name,
      );
    },
    listResourcesOrThrow: async (
      _k: string,
      kind: string,
      by: string,
      space?: string,
    ) => {
      answering('cluster');
      const [, label, ids] = /^(\S+) in \((.*)\)$/.exec(by) ?? [];
      return outside.things.filter(
        (t) =>
          t.kind === kind &&
          (!space || t.metadata.namespace === space) &&
          (label
            ? ids.split(',').includes(t.metadata.labels?.[label])
            : !by || by in (t.metadata.labels ?? {})),
      );
    },
    deleteResource: async (
      _k: string,
      kind: string,
      name: string,
      space: string,
    ) => {
      answering('cluster');
      outside.things = outside.things.filter(
        ({ kind: k, metadata }) =>
          k !== kind || metadata.name !== name || metadata.namespace !== space,
      );
    },
    listPodsByLabel: async (_k: string, space: string, by: string) => {
      answering('cluster');
      const [label, value] = by.split('=');
      return outside.things.filter(
        ({ kind, metadata }) =>
          kind === 'Pod' &&
          metadata.namespace === space &&
          (value
            ? metadata.labels?.[label] === value
            : label in (metadata.labels ?? {})),
      );
    },
    deleteNamespace: async (_k: string, name: string) => {
      answering('cluster');
      const space = outside.things.find(
        (t) => t.kind === 'Namespace' && t.metadata.name === name,
      )!;
      space.metadata.deletionTimestamp = 'now';
    },
  };
  const provider = {
    listRecords: async () => {
      answering('dns');
      return [...outside.records];
    },
    deleteRecord: async (_zone: string, id: string) => {
      answering('dns');
      outside.records = outside.records.filter((r) => r.recordId !== id);
    },
  };
  const copy = {
    listRecords: async () => {
      answering('copy');
      return [...outside.copies];
    },
  };
  const endpoints = {
    getEndpoint: async (id: string) => {
      const row = await rows.endpoints.findOne({ where: { id } });
      if (!row) throw new NotFoundException();
      return {
        ...row,
        clusterDnsZone: {
          dnsZone: (await rows.zones.find({ where: { id: ID.zone } }))[0],
        },
      };
    },
    otherRoutesOnHost: async ({ id, fqdn }: Row) =>
      (await rows.endpoints.find({ where: { fqdn } })).filter(
        (e) => e.id !== id,
      ),
    deleteEndpoint: async (id: string) => {
      await rows.endpoints.delete({ id });
    },
  };
  const reconciliation = {
    deleteEndpointResources: async (
      id: string,
      { onlyOwnDns }: { onlyOwnDns?: boolean } = {},
    ) => {
      const row = await rows.endpoints.findOne({ where: { id } });
      answering('dns');
      const name = (row!.fqdn as string).split('.')[0];
      const [cluster] = await rows.clusters.find({ where: { id: ID.cluster } });
      const goes = onlyOwnDns ? recordsOf(cluster as never) : () => true;
      outside.records = outside.records.filter(
        (r) => r.name !== name || !goes(r as never),
      );
    },
  };

  return {
    outside,
    record,
    answering,
    kubernetes,
    provider,
    copy,
    endpoints,
    reconciliation,
  };
}

export type Outside = ReturnType<typeof outsideWorld>['outside'];

function thing(
  kind: string,
  name: string,
  namespace?: string,
  labels: Row = {},
): Thing {
  return { kind, metadata: { name, namespace, labels } };
}

export function volume(name: string, namespace: string, policy: string): Thing {
  return {
    kind: 'PersistentVolume',
    metadata: { name },
    spec: {
      persistentVolumeReclaimPolicy: policy,
      claimRef: { namespace, name: 'data-db-0' },
    },
  };
}
