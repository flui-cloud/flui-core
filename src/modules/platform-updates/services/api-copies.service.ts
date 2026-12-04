import { Injectable } from '@nestjs/common';
import { hostname } from 'node:os';
import { KubernetesService } from '../../infrastructure/shared/services/kubernetes.service';
import { MasterAccessService } from './master-access.service';

const API_NAMESPACE = 'flui-system';
const API_SELECTOR = 'app=flui-api';

/** The other copies of the API running beside this one. */
@Injectable()
export class ApiCopiesService {
  constructor(
    private readonly kubernetes: KubernetesService,
    private readonly masters: MasterAccessService,
  ) {}

  /**
   * How many API pods run another image than this one, the ones still shutting
   * down included; null when it cannot be told.
   */
  async otherVersions(): Promise<number | null> {
    try {
      const { kubeconfig } = await this.masters.controlMaster();
      const pods = await this.kubernetes.listResources(
        kubeconfig,
        'Pod',
        API_NAMESPACE,
        API_SELECTOR,
      );
      const me = process.env.HOSTNAME || hostname();
      const image = (p: any): string | undefined =>
        p?.spec?.containers?.[0]?.image;
      const mine = image(pods.find((p) => p?.metadata?.name === me));
      if (!mine) return null;
      return pods.filter((p) => image(p) !== mine).length;
    } catch {
      return null;
    }
  }
}
