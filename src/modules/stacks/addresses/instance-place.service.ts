import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import { KubernetesService } from '../../infrastructure/shared/services/kubernetes.service';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import type { CopyDestination, CopyRemap } from '../core/copy-remap.core';
import type { CopyRefusal, StackSnapshot } from '../core/stack-snapshot.core';
import {
  CopyImagesService,
  CopyToCheck,
} from '../services/copy-images.service';
import { InstanceSpaceService } from '../services/instance-space.service';
import {
  ForeseenAddresses,
  InstanceAddressesService,
} from './instance-addresses.service';
import {
  classesNeeded,
  isOlder,
  lastSteps,
  versionOf,
} from './instance-place.core';
import { type CopyNote } from '../core/copy-notes.core';

const DEFAULT_CLASS = 'storageclass.kubernetes.io/is-default-class';

interface Found {
  refused: CopyRefusal[];
  noted: CopyNote[];
}

/**
 * Whether a temporary instance can be made where it was asked for. What cannot
 * be made sure of is refused: nothing about another cluster is assumed.
 */
@Injectable()
export class InstancePlaceService {
  private readonly logger = new Logger(InstancePlaceService.name);

  constructor(
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
    private readonly addresses: InstanceAddressesService,
    private readonly spaces: InstanceSpaceService,
    private readonly images: CopyImagesService,
    private readonly k8s: KubernetesService,
    private readonly encryption: EncryptionService,
  ) {}

  addressesFor(
    snapshot: StackSnapshot,
    { clusterId, code }: CopyDestination,
    originKey?: string,
  ): Promise<ForeseenAddresses> {
    const { stackId } = snapshot.source;
    return this.addresses.foresee(
      clusterId,
      { stackId, originKey: originKey ?? code },
      snapshot,
    );
  }

  /** Whether other versions run where an instance is already. */
  imagesFor(
    snapshot: StackSnapshot,
    copy: CopyToCheck,
    requestedBy: string | null,
  ): Promise<Found> {
    return this.images.check(snapshot, copy, requestedBy);
  }

  async check(
    snapshot: StackSnapshot,
    remap: CopyRemap,
    requestedBy: string | null,
  ): Promise<Found> {
    const found = lastSteps(snapshot);
    const { clusterId } = remap.destination;
    if (clusterId === snapshot.source.clusterId) return found;
    const there = await this.elsewhere(snapshot, remap, requestedBy);
    return {
      refused: [...found.refused, ...there.refused],
      noted: [...found.noted, ...there.noted],
    };
  }

  private async elsewhere(
    snapshot: StackSnapshot,
    remap: CopyRemap,
    requestedBy: string | null,
  ): Promise<Found> {
    const refused: CopyRefusal[] = [];
    const refuse = (
      reason: string,
      component = snapshot.source.name,
      field = 'cluster',
    ) => refused.push({ component, field, reason });
    const [from, to] = await Promise.all(
      [snapshot.source.clusterId, remap.destination.clusterId].map((id) =>
        this.clusters.findOne({ where: { id } }),
      ),
    );
    if (!to) {
      refuse('The cluster chosen for the copy does not exist.');
      return { refused, noted: [] };
    }
    const [here, there] = await Promise.all([
      this.versionOn(from),
      this.versionOn(to),
    ]);
    const silentOriginal = here ? null : from;
    const silent = there ? silentOriginal : to;
    if (silent !== null || !here || !there) {
      refuse(
        `The cluster ${silent?.name ?? 'of the original'} did not answer, so Flui could not make sure that the copy can run on ${to.name}. Try again when it does.`,
      );
      return { refused, noted: [] };
    }
    if (!here.version || !there.version) {
      refuse(`Flui could not tell which version ${to.name} runs.`);
    } else if (isOlder(there.version, here.version)) {
      refuse(
        `${to.name} runs version ${there.version} and the original runs on ${here.version}. Update ${to.name} first: an older cluster may not know what the stack is made with.`,
      );
    }
    const kubeconfig = this.encryption.decrypt(to.kubeconfigEncrypted);
    const isolated = await this.spaces
      .isIsolated(to.id, kubeconfig)
      .catch(() => false);
    if (!isolated) {
      refuse(
        `The servers of ${to.name} are not confirmed to keep applications on the same server apart, so nothing of this stack is copied there. Turn on server isolation for the cluster, wait until every server reports it, then try again.`,
      );
    }
    await this.checkStorage(snapshot, to, kubeconfig, refuse);
    const images = await this.images.check(snapshot, remap, requestedBy);
    return { refused: [...refused, ...images.refused], noted: images.noted };
  }

  private async checkStorage(
    snapshot: StackSnapshot,
    to: ClusterEntity,
    kubeconfig: string,
    refuse: (reason: string, component?: string, field?: string) => void,
  ): Promise<void> {
    const needed = classesNeeded(snapshot);
    if (!needed.length) return;
    const classes: Array<{
      metadata?: { name?: string; annotations?: Record<string, string> };
    }> | null = await this.k8s
      .listResourcesOrThrow(kubeconfig, 'StorageClass', '')
      .catch(() => null);
    for (const { component, storageClass } of needed) {
      const has = classes?.some(({ metadata }) =>
        storageClass
          ? metadata?.name === storageClass
          : metadata?.annotations?.[DEFAULT_CLASS] === 'true',
      );
      if (has) continue;
      refuse(
        classes
          ? `${to.name} has no storage of the kind its data needs.`
          : `Flui could not make sure that ${to.name} has storage of the kind its data needs. Try again in a few minutes.`,
        component,
        'storage',
      );
    }
  }

  /** The oldest version among its servers; null when it does not answer. */
  private async versionOn(
    cluster: ClusterEntity | null,
  ): Promise<{ version: string | null } | null> {
    if (!cluster?.kubeconfigEncrypted) return null;
    try {
      const nodes = await this.k8s.listNodes(
        this.encryption.decrypt(cluster.kubeconfigEncrypted),
      );
      if (!nodes.length) return null;
      const versions = nodes.map((n) =>
        versionOf(n.status?.nodeInfo?.kubeletVersion),
      );
      return {
        version: versions.includes(null)
          ? null
          : versions.reduce(
              (oldest, v) => (isOlder(v, oldest) ? v : oldest),
              versions[0],
            ),
      };
    } catch (error) {
      this.logger.warn(
        `The servers of ${cluster.name} could not be read: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }
}
