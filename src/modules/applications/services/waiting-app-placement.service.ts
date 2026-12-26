import { Injectable, Logger } from '@nestjs/common';
import { KubernetesService } from '../../infrastructure/shared/services/kubernetes.service';
import { waitsForRoom } from '../../infrastructure/shared/utils/waits-for-room.util';
import { ApplicationEntity } from '../entities/application.entity';
import { ApplicationsRepository } from '../repositories/applications.repository';
import { DedicatedPlacementService } from './dedicated-placement.service';

export interface AppWorkload {
  kind: 'Deployment' | 'StatefulSet';
  name: string;
}

/**
 * An app with its own disk is tied to one machine when it is first deployed. If
 * that machine turns out to be full and the disk was never created, the tie
 * holds nothing, and it would keep the app waiting beside a node with room.
 */
@Injectable()
export class WaitingAppPlacementService {
  private readonly logger = new Logger(WaitingAppPlacementService.name);

  constructor(
    private readonly kubernetes: KubernetesService,
    private readonly placement: DedicatedPlacementService,
    private readonly applications: ApplicationsRepository,
  ) {}

  /** The machine the app was tied to instead, or null when it stays as it is. */
  async placeAgain(
    app: ApplicationEntity,
    kubeconfig: string,
    workloads: AppWorkload[],
  ): Promise<string | null> {
    if (app.persistenceScope !== 'dedicated' || !workloads.length) return null;
    if (!app.dedicatedNodeName && !app.allowMasterPlacement) return null;

    const { coreApi } = this.kubernetes.getKubeClient(kubeconfig);
    const pods = await this.kubernetes.listPodsByLabel(
      kubeconfig,
      app.k8sNamespace,
      `flui-app-id=${app.id}`,
    );
    const claims = pods.flatMap((pod) =>
      (pod.spec?.volumes ?? [])
        .map((volume) => volume.persistentVolumeClaim?.claimName)
        .filter((name): name is string => Boolean(name)),
    );
    if (!claims.length || !pods.every(waitsForRoom)) return null;
    for (const name of new Set(claims)) {
      const claim = await coreApi.readNamespacedPersistentVolumeClaim({
        name,
        namespace: app.k8sNamespace,
      });
      if (claim.status?.phase !== 'Pending' || claim.spec?.volumeName) {
        return null;
      }
    }

    const node = await this.placement.workerWithRoom(app);
    if (!node) return null;

    for (const { kind, name } of workloads) {
      await this.kubernetes.tieWorkloadToNode(
        kubeconfig,
        kind,
        app.k8sNamespace,
        name,
        node,
      );
    }
    await this.applications.update(app.id, {
      dedicatedNodeName: node,
      allowMasterPlacement: false,
    });
    // A StatefulSet does not replace a pod that never became ready.
    for (const pod of pods) {
      const name = pod.metadata?.name;
      if (name && pod.metadata?.ownerReferences?.[0]?.kind === 'StatefulSet') {
        await coreApi.deleteNamespacedPod({
          name,
          namespace: app.k8sNamespace,
        });
      }
    }
    this.logger.log(
      `${app.slug} had no disk yet and no room on ${app.dedicatedNodeName ?? 'the master'}: it starts on ${node}`,
    );
    return node;
  }
}
