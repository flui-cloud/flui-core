import { HttpException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Not, QueryFailedError, Repository } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import {
  ENDPOINT_ID_LABEL,
  MIDDLEWARES_ANNOTATION,
} from '../../dns/constants/endpoint-labels';
import { AppEndpointEntity } from '../../dns/entities/app-endpoint.entity';
import { ClusterDnsZoneEntity } from '../../dns/entities/cluster-dns-zone.entity';
import { CertChallenge } from '../../dns/enums/cert-challenge.enum';
import { EndpointType } from '../../dns/enums/endpoint-type.enum';
import { HostnameMode } from '../../dns/enums/hostname-mode.enum';
import { EndpointHostGuardService } from '../../dns/services/endpoint-host-guard.service';
import { recordsOf } from '../../dns/utils/dns-release.core';
import { resolveRecordName } from '../../dns/utils/resolve-record-name.util';
import { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import { KubernetesService } from '../../infrastructure/shared/services/kubernetes.service';
import { ReconciliationStatus } from '../../infrastructure/shared/enums/reconciliation-status.enum';
import { DnsProviderFactory } from '../../providers/core/factories/dns-provider.factory';
import { DnsRecordType } from '../../providers/interfaces/dns-provider.interface';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import { opensToAnybody } from '../core/instance-settings.core';
import { isWanted } from '../core/stack-instance-state.core';
import { StackInstanceEntity } from '../entities/stack-instance.entity';
import { CannotGoOnError, TroubleError } from '../executor/executor-errors';
import { instanceLeaving } from '../stack-errors';
import { InstanceRoute, isProtected } from './instance-addresses.core';

const UNIQUE_VIOLATION = '23505';
const NAME_TYPES = [DnsRecordType.A, DnsRecordType.AAAA, DnsRecordType.CNAME];

/** What a visitor meets before the application. */
export interface LiveGate {
  signIn: boolean;
  /** Something is published there and nothing asks who is coming. */
  unguarded: boolean;
  /** Only some addresses get as far as the sign-in. */
  addressFilter: boolean;
}

interface LiveObject {
  metadata?: { annotations?: Record<string, string> };
  spec?: {
    forwardAuth?: { address?: string };
    ipAllowList?: { sourceRange?: string[] };
  };
}

export interface RouteToRecord {
  cluster: ClusterEntity;
  application: ApplicationEntity;
  route: InstanceRoute;
  zone: ClusterDnsZoneEntity | null;
  /** One certificate of the cluster covers every address. */
  sharedCertificate: boolean;
}

/**
 * The rows of the addresses of an instance. One is written whole, sign-in
 * included, in a single insert: anything that brings the routes of a cluster
 * up to date may read it a moment later.
 */
@Injectable()
export class InstanceRoutesService {
  constructor(
    @InjectRepository(AppEndpointEntity)
    private readonly rows: Repository<AppEndpointEntity>,
    private readonly hosts: EndpointHostGuardService,
    private readonly dnsProviders: DnsProviderFactory,
    private readonly k8s: KubernetesService,
    private readonly encryption: EncryptionService,
  ) {}

  /** Where the parts of each instance answer now. An instance that has none there is not in it. */
  async published(
    instanceIds: string[],
  ): Promise<Map<string, Array<{ component: string; url: string }>>> {
    const found = new Map<string, Array<{ component: string; url: string }>>();
    if (!instanceIds.length) return found;
    const rows = await this.rows.find({
      where: {
        application: { stackInstanceId: In(instanceIds) },
        lastReconciliationAt: Not(IsNull()),
        closedAt: IsNull(),
      },
      relations: ['application'],
      order: { createdAt: 'ASC' },
    });
    for (const { application, fqdn, routePath } of rows) {
      const { stackInstanceId, componentName } = application;
      found.set(stackInstanceId, [
        ...(found.get(stackInstanceId) ?? []),
        {
          component: componentName,
          url: `https://${fqdn}${routePath === '/' ? '' : routePath}`,
        },
      ]);
    }
    return found;
  }

  allOf(instanceId: string): Promise<AppEndpointEntity[]> {
    return this.rows.find({
      where: { application: { stackInstanceId: instanceId } },
    });
  }

  /** What stands before a route on its cluster now, whatever is on record. */
  async gateOf(
    cluster: ClusterEntity,
    { id, k8sNamespace }: AppEndpointEntity,
  ): Promise<LiveGate> {
    const kubeconfig = this.encryption.decrypt(cluster.kubeconfigEncrypted);
    const routes: LiveObject[] = await this.k8s.listResourcesOrThrow(
      kubeconfig,
      'Ingress',
      `${ENDPOINT_ID_LABEL}=${id}`,
      k8sNamespace,
    );
    const gates = await Promise.all(
      routes.map(async (route) => {
        const refs =
          route.metadata?.annotations?.[MIDDLEWARES_ANNOTATION] ?? '';
        const names = refs
          .split(',')
          .flatMap((ref) =>
            ref.startsWith(`${k8sNamespace}-`)
              ? [ref.slice(k8sNamespace.length + 1).split('@')[0]]
              : [],
          );
        const rules: Array<LiveObject | null> = await Promise.all(
          names.map((name) =>
            this.k8s.getResource(kubeconfig, 'Middleware', name, k8sNamespace),
          ),
        );
        return {
          signIn: rules.some((r) =>
            r?.spec?.forwardAuth?.address?.endsWith(`/gateway/${id}`),
          ),
          addressFilter: rules.some(
            (r) => !!r?.spec?.ipAllowList?.sourceRange?.length,
          ),
        };
      }),
    );
    return {
      signIn: gates.length > 0 && gates.every((g) => g.signIn),
      unguarded: gates.some((g) => !g.signIn),
      addressFilter: gates.length > 0 && gates.every((g) => g.addressFilter),
    };
  }

  /** The row there is, or a new one once nothing else answers at that name. */
  async record(wanted: RouteToRecord): Promise<AppEndpointEntity> {
    const known = await this.known(wanted);
    if (known) return known;
    await this.assertFree(wanted);
    try {
      await this.insert(wanted);
    } catch (error) {
      if (!isTaken(error)) throw error;
    }
    const written = await this.known(wanted);
    if (!written) throw new Error(`${wanted.route.host} was not recorded.`);
    return written;
  }

  private async known({
    application,
    route: { host, path },
  }: RouteToRecord): Promise<AppEndpointEntity | null> {
    const onHost = await this.rows.find({
      where: { fqdn: host },
      relations: ['application', 'clusterDnsZone', 'clusterDnsZone.dnsZone'],
    });
    const foreign = onHost.some(
      (e) => e.application?.stackInstanceId !== application.stackInstanceId,
    );
    const own = onHost.find((e) => e.routePath === path);
    if (foreign || (own && own.applicationId !== application.id)) {
      throw new CannotGoOnError(
        `The address ${host} is already in use.`,
        application.componentName,
      );
    }
    return own ?? null;
  }

  private async assertFree({
    cluster,
    application,
    route: { host },
    zone,
  }: RouteToRecord): Promise<void> {
    try {
      await this.hosts.assertClaimable(cluster, application.k8sNamespace, host);
    } catch (error) {
      if (!(error instanceof HttpException)) throw error;
      // An earlier instance may be a moment from letting go, and a cluster that does not answer may in a minute.
      throw new TroubleError(
        `Flui could not make sure that nothing else answers at ${host} on ${cluster.name}.`,
        undefined,
        error,
      );
    }
    if (!zone) return;
    const { dnsZone } = zone;
    const name = resolveRecordName(host, dnsZone.zoneName);
    const records = await this.dnsProviders
      .forZoneOrFail(dnsZone)
      .listRecords(dnsZone.providerZoneId);
    const elsewhere = records.some(
      (r) =>
        r.name === name &&
        NAME_TYPES.includes(r.type) &&
        !recordsOf(cluster)(r),
    );
    if (elsewhere) {
      throw new CannotGoOnError(
        `The DNS zone ${dnsZone.zoneName} already sends ${host} somewhere else, and Flui left it as it is.`,
        application.componentName,
      );
    }
  }

  private insert({
    cluster,
    application,
    route,
    zone,
    sharedCertificate,
  }: RouteToRecord): Promise<void> {
    return this.rows.manager.transaction(async (manager) => {
      const instance = await manager.findOne(StackInstanceEntity, {
        where: { id: application.stackInstanceId },
        lock: { mode: 'pessimistic_read' },
      });
      if (!instance || !isWanted(instance.state)) throw instanceLeaving();
      if (!isProtected(route.gateway) && !opensToAnybody(instance)) {
        throw new Error(
          `${route.host} would not ask for a sign-in, and nobody asked for that.`,
        );
      }
      await manager.insert(AppEndpointEntity, {
        clusterId: cluster.id,
        applicationId: application.id,
        clusterDnsZoneId: zone?.id ?? null,
        endpointType: EndpointType.PUBLIC,
        fqdn: route.host,
        routePath: route.path,
        serviceName: application.name,
        k8sServiceName: `${application.slug}-svc`,
        k8sNamespace: application.k8sNamespace,
        k8sServicePort: route.port,
        dnsRecordType: DnsRecordType.A,
        certificateRequired: true,
        certChallenge: sharedCertificate
          ? CertChallenge.DNS_01
          : CertChallenge.HTTP_01,
        hostnameMode: zone ? HostnameMode.DOMAIN : HostnameMode.IP,
        gatewayConfig: route.gateway,
        reconciliationStatus: ReconciliationStatus.PENDING,
      });
    });
  }
}

const isTaken = (error: unknown): boolean =>
  error instanceof QueryFailedError &&
  (error.driverError as { code?: string } | undefined)?.code ===
    UNIQUE_VIOLATION;
