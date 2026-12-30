import { HttpException, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Not, Repository } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { AppEndpointEntity } from '../../dns/entities/app-endpoint.entity';
import { HostnameMode } from '../../dns/enums/hostname-mode.enum';
import { AppEndpointReconciliationService } from '../../dns/services/app-endpoint-reconciliation.service';
import { AppEndpointService } from '../../dns/services/app-endpoint.service';
import { ClusterDnsZoneService } from '../../dns/services/cluster-dns-zone.service';
import { EndpointModeResolverService } from '../../dns/services/endpoint-mode-resolver.service';
import { WildcardCertificateConfigService } from '../../dns/services/wildcard-certificate-config.service';
import { clusterIngressValues } from '../../dns/utils/ingress-addresses.core';
import { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import { ReconciliationStatus } from '../../infrastructure/shared/enums/reconciliation-status.enum';
import { CertificateProvider } from '../../providers/enums/certificate-provider.enum';
import { CertificateStatus } from '../../providers/interfaces/certificate-provider.interface';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import { opensToAnybody } from '../core/instance-settings.core';
import { StackInstanceState } from '../core/stack-instance-state.core';
import {
  CopyRefusal,
  StackSnapshot,
  snapshotFrom,
} from '../core/stack-snapshot.core';
import { StackInstanceEntity } from '../entities/stack-instance.entity';
import {
  CannotGoOnError,
  OutOfDateError,
  TroubleError,
} from '../executor/executor-errors';
import type { InstanceAddressesPort } from '../executor/instance-ports';
import { StackInstancesRepository } from '../repositories/stack-instances.repository';
import { InstanceAddressProbe } from './instance-address.probe';
import {
  AddressOwner,
  InstanceRoute,
  addressLabel,
  hostsOf,
  isProtected,
  routesOf,
} from './instance-addresses.core';
import { InstanceRoutesService } from './instance-routes.service';
import { type CopyNote, noteOf } from '../core/copy-notes.core';

export interface ForeseenAddresses {
  /** The address of the instance for each public host of the stack. */
  addresses: Record<string, string>;
  refused: CopyRefusal[];
  noted: CopyNote[];
}

/** One look at the name servers: what is not there yet is looked at again at the next pass. */
const NAME_WAIT_MS = 5_000;
/** An authority answers within minutes, and so does a name server: past this something is wrong. */
const PATIENCE_MS = 30 * 60_000;

/**
 * The addresses of temporary instances. What decides who may open one is on
 * the cluster before the address is: the route is recorded with its sign-in,
 * the rule is applied, then the route that names it, and the name last. Only
 * one that was made to be open to anybody goes without.
 */
@Injectable()
export class InstanceAddressesService implements InstanceAddressesPort {
  private readonly logger = new Logger(InstanceAddressesService.name);

  constructor(
    @InjectRepository(StackInstanceEntity)
    private readonly rows: Repository<StackInstanceEntity>,
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
    private readonly instances: StackInstancesRepository,
    private readonly encryption: EncryptionService,
    private readonly routes: InstanceRoutesService,
    private readonly endpoints: AppEndpointService,
    private readonly reconciliation: AppEndpointReconciliationService,
    private readonly zones: ClusterDnsZoneService,
    private readonly names: EndpointModeResolverService,
    private readonly wildcard: WildcardCertificateConfigService,
    private readonly probe: InstanceAddressProbe,
  ) {}

  /** What the addresses will be, and why there can be none. It changes nothing. */
  async foresee(
    clusterId: string,
    owner: AddressOwner,
    snapshot: StackSnapshot,
  ): Promise<ForeseenAddresses> {
    const hosts = hostsOf(snapshot);
    const foreseen: ForeseenAddresses = {
      addresses: {},
      refused: [],
      noted: [],
    };
    if (!hosts.length) return foreseen;
    const cluster = await this.clusterOf(clusterId);
    const refuse = (component: string, reason: string) =>
      foreseen.refused.push({ component, field: 'public address', reason });
    const first = hosts[0].component.label;
    if (!(await this.hasSignIn(cluster))) {
      refuse(first, noSignIn(cluster));
      return foreseen;
    }
    const zone = await this.zones.getZoneAssignment(clusterId);
    if (!zone && !cluster.masterIpAddress) {
      refuse(
        first,
        `The cluster ${cluster.name} has neither a DNS zone nor a public address yet, so the copy cannot have one.`,
      );
      return foreseen;
    }
    for (const { from, component } of hosts) {
      if (from.startsWith('*')) {
        refuse(
          component.label,
          `It answers for every name under ${from.slice(2)}, and a temporary instance has one address for each of its stack.`,
        );
        continue;
      }
      foreseen.addresses[from] = this.endpoints.normalizeFqdn(
        this.names.generateFqdn(
          zone ? HostnameMode.DOMAIN : HostnameMode.IP,
          addressLabel(component.name, from, owner),
          cluster,
          zone,
        ),
      );
    }
    if (!(await this.sharesCertificate(clusterId, !!zone))) {
      foreseen.noted.push(
        noteOf(
          'certificate_limits',
          `Each address asks for a certificate of its own on ${cluster.name}. The certificate authority issues a limited number of them every week, so many temporary instances may have to wait. Set up the certificate for the whole DNS zone on the cluster to avoid it.`,
        ),
      );
    }
    return foreseen;
  }

  async reserve(
    instance: StackInstanceEntity,
    snapshot: StackSnapshot,
  ): Promise<Record<string, string>> {
    const known = await this.recorded(instance.id);
    if (known) return known;
    const { addresses, refused } = await this.foresee(
      instance.clusterId,
      instance,
      snapshot,
    );
    const [first] = refused;
    if (first) throw new CannotGoOnError(first.reason, first.component);
    await this.rows.update(
      { id: instance.id, addresses: IsNull(), cleaningSince: IsNull() },
      { addresses },
    );
    const written = await this.recorded(instance.id);
    if (!written) throw new OutOfDateError('It is not wanted any more.');
    return written;
  }

  async publish(
    instance: StackInstanceEntity,
    applications: ApplicationEntity[],
  ): Promise<string | null> {
    const addresses = (await this.recorded(instance.id)) ?? {};
    if (!Object.keys(addresses).length) return null;
    const { snapshotSealed } = await this.instances.sealedOf(instance.id);
    const cluster = await this.clusterOf(instance.clusterId);
    if (!(await this.hasSignIn(cluster))) {
      throw new TroubleError(noSignIn(cluster));
    }

    const anybody = opensToAnybody(
      await this.rows.findOne({ where: { id: instance.id } }),
    );
    const awaited = new Set<string>();
    let open: OpenToStrangersError | null = null;
    for (const route of routesOf(
      snapshotFrom(this.encryption.decrypt(snapshotSealed)),
      addresses,
      anybody,
    )) {
      const application = applications.find(
        (a) => a.componentName === route.component,
      );
      // Taken out of the instance by a person.
      if (!application) continue;
      const before = await this.standsBefore(instance, route.host);
      try {
        const waiting = before
          ? `the address ${route.host}, which an earlier temporary instance still holds`
          : await this.publishOne(cluster, application, route, anybody);
        if (waiting) awaited.add(waiting);
      } catch (error) {
        // The others are looked at all the same: one that is open too is closed now.
        if (!(error instanceof OpenToStrangersError)) throw error;
        open ??= error;
      }
    }
    if (open) throw open;
    return awaited.size ? [...awaited].join(', ') : null;
  }

  async close({ id }: StackInstanceEntity): Promise<void> {
    // Those closed before too: whoever closed one may have stopped halfway.
    for (const endpoint of await this.routes.allOf(id)) {
      // First, so nothing that brings routes up to date puts it back meanwhile.
      await this.endpoints.markClosed(endpoint.id, new Date());
      await this.takeDown(endpoint.id);
    }
  }

  private async publishOne(
    cluster: ClusterEntity,
    application: ApplicationEntity,
    route: InstanceRoute,
    anybody: boolean,
  ): Promise<string | null> {
    const zone = await this.zones.getZoneForFqdn(cluster.id, route.host);
    let endpoint = await this.routes.record({
      cluster,
      application,
      route,
      zone,
      sharedCertificate: await this.sharesCertificate(cluster.id, !!zone),
    });
    if (!anybody && !isProtected(endpoint.gatewayConfig)) {
      throw new CannotGoOnError(
        `Its address ${route.host} lost its sign-in, so it is not published.`,
        application.componentName,
      );
    }
    const { id } = endpoint;
    try {
      if (endpoint.closedAt) {
        // Whoever closed it may have stopped halfway.
        await this.takeDown(id);
        await this.endpoints.markClosed(id, null);
      }
      if (endpoint.closedAt || !endpoint.lastReconciliationAt) {
        await this.reconciliation.prepareRouteOn(id, cluster.id, null);
      }
      if (
        endpoint.closedAt ||
        endpoint.reconciliationStatus !== ReconciliationStatus.IN_SYNC ||
        endpoint.certificateDeferredSince
      ) {
        const ran = await this.reconciliation.reconcile(id, {
          dnsWaitMs: NAME_WAIT_MS,
        });
        if (!ran) return `the address ${route.host}`;
        endpoint = await this.endpoints.getEndpoint(id);
      }
    } catch (error) {
      if (isAnswer(error)) throw error;
      throw new TroubleError(
        `The address ${route.host} could not be put in place yet.`,
        undefined,
        error,
      );
    }
    return this.lacks(
      endpoint,
      cluster,
      route,
      anybody && !isProtected(endpoint.gatewayConfig),
    );
  }

  /** What an address that is published still misses, or null when a visitor gets the page to sign in, or gets there where anybody may. */
  private async lacks(
    endpoint: AppEndpointEntity,
    cluster: ClusterEntity,
    { host, path }: InstanceRoute,
    anybody: boolean,
  ): Promise<string | null> {
    const { id } = endpoint;
    const servers = clusterIngressValues(cluster);
    const trusted = await this.isTrusted(endpoint);
    const answers = await Promise.all(
      servers.map((server) =>
        this.probe.ask({ host, path, server, endpointId: id, trusted }),
      ),
    );
    const gate = await this.routes.gateOf(cluster, endpoint);
    // Without its sign-in it is open from the moment the application answers.
    if (!anybody && (gate.unguarded || answers.some((a) => a.got === 'open'))) {
      this.logger.error(`${host} had no sign-in in front and was closed`);
      // First, so nothing that brings routes up to date puts it back meanwhile.
      await this.endpoints.markClosed(id, new Date());
      await this.takeDown(id);
      throw new OpenToStrangersError(
        `${host} could be opened without a sign-in, so it was closed.`,
      );
    }
    const late =
      Date.now() - new Date(endpoint.createdAt).getTime() > PATIENCE_MS;
    const awaits = (what: string, cause?: string | null) => {
      const said = `${what} ${host}`;
      if (late) {
        throw new TroubleError(
          `It is taking too long: still waiting for ${said}.`,
          undefined,
          cause,
        );
      }
      return said;
    };

    const live = await this.reconciliation.getCertificateStatus(id);
    if (live.status === CertificateStatus.FAILED) {
      throw new TroubleError(
        `The certificate authority did not issue a certificate for ${host}. Flui asks again by itself.`,
        undefined,
        live.message,
      );
    }
    if (live.status !== CertificateStatus.VALID) {
      return awaits('the certificate of', live.message);
    }
    await this.endpoints.updateCertificateStatus(id, live.status, null);
    const answer = await this.reconciliation.publishedAnswer(id);
    if (answer?.expected.some((v) => !answer.published.includes(v))) {
      return awaits('the DNS record of');
    }
    if (answers.some((a) => !a.certificate)) {
      return awaits('the certificate to be in use at');
    }
    // What the application says at that path is its own business.
    if (anybody) return gate.unguarded ? null : awaits('the route of');
    if (!gate.signIn) return awaits('the sign-in in front of');
    const closed = answers.every(
      ({ got }) =>
        got === 'sign_in' || (got === 'refused' && gate.addressFilter),
    );
    return answers.length && closed ? null : awaits('an answer at');
  }

  private async takeDown(id: string): Promise<void> {
    await this.reconciliation.deleteEndpointResources(id, {
      mustClear: true,
      onlyOwnDns: true,
    });
    await this.endpoints.markDrift(id);
  }

  /** The instance this address was of before, until nothing of it is left there. */
  private async standsBefore(
    instance: StackInstanceEntity,
    host: string,
  ): Promise<boolean> {
    if (!instance.stackId) return false;
    const others = await this.rows.find({
      where: {
        stackId: instance.stackId,
        originKey: instance.originKey,
        id: Not(instance.id),
        // An administrator stopped waiting for an abandoned one: what it still holds is looked at by itself.
        state: Not(
          In([StackInstanceState.REMOVED, StackInstanceState.ABANDONED]),
        ),
      },
    });
    return others.some((o) => Object.values(o.addresses ?? {}).includes(host));
  }

  private async isTrusted(endpoint: AppEndpointEntity): Promise<boolean> {
    const provider = endpoint.wildcardCertificateId
      ? (await this.zones.resolveWildcardIssuer(endpoint.clusterId))
          ?.certificateProvider
      : (endpoint.certificateProvider ??
        endpoint.clusterDnsZone?.certificateProvider);
    return provider !== CertificateProvider.LETS_ENCRYPT_STAGING;
  }

  private async sharesCertificate(
    clusterId: string,
    hasZone: boolean,
  ): Promise<boolean> {
    return (
      hasZone &&
      this.wildcard.isEnabled() &&
      !!(await this.zones.resolveWildcardIssuer(clusterId))
    );
  }

  private async hasSignIn(cluster: ClusterEntity): Promise<boolean> {
    return !!(await this.reconciliation.resolveGatewayForwardAuthAddress(
      { id: 'any' },
      cluster,
    ));
  }

  private async clusterOf(id: string): Promise<ClusterEntity> {
    const cluster = await this.clusters.findOne({ where: { id } });
    if (!cluster) throw new CannotGoOnError('Its cluster was removed.');
    return cluster;
  }

  private async recorded(id: string): Promise<Record<string, string> | null> {
    const row = await this.rows.findOne({ where: { id } });
    return row?.addresses ?? null;
  }
}

class OpenToStrangersError extends CannotGoOnError {}

/** Written by Flui for people, unlike what a provider or a cluster said. */
const isAnswer = (error: unknown): boolean =>
  error instanceof HttpException &&
  error.getStatus() < 500 &&
  !!(error.getResponse() as { code?: string }).code;

const noSignIn = ({ name }: ClusterEntity) =>
  `Temporary instances are only opened by people who sign in to Flui, and nothing on the cluster ${name} can check that. Install the Flui Auth Proxy on it, then try again.`;
