import { lookup } from 'node:dns/promises';
import { Injectable } from '@nestjs/common';
import type { BackupDestinationEntity } from '../../../backups/entities/backup-destination.entity';
import { kopiaEndpoint } from '../../../backups/utils/kopia-repository.util';
import { guestExceptions } from '../../../infrastructure/egress/egress-policy.core';
import { InstallationAddressesService } from '../../../infrastructure/egress/installation-addresses.service';
import {
  CLUSTER_RESERVED_CIDRS,
  cidrContains,
} from '../../../infrastructure/networking/wireguard-address-pool';
import { KubernetesService } from '../../../infrastructure/shared/services/kubernetes.service';
import { CannotGoOnError } from '../../executor/executor-errors';

type Archive = Pick<
  BackupDestinationEntity,
  'endpoint' | 'bucket' | 'forcePathStyle'
>;

/** What a load may reach to read its backup, and nothing else outside. */
export interface ArchiveWay {
  host: string;
  port: number;
  /** An archive on the internet has no address that stays, so all of it is open on that port, but for these. */
  except?: string[];
  /** One that answers on a private address, or on a server of this installation, is all there is to reach. */
  only?: string[];
}

const INSIDE = /^[^.]+$|\.svc$|\.cluster\.local$/;

const NOT_FROM_THERE =
  'The storage of this backup answers only inside the cluster of the original, so it cannot be read from another one. Keep backups in a storage both clusters reach, then take a new one.';

/** Where the storage of a backup answers, as seen from outside the cluster it was written from. */
@Injectable()
export class ArchiveWayService {
  constructor(
    private readonly k8s: KubernetesService,
    private readonly installation: InstallationAddressesService,
  ) {}

  /** `kubeconfig` is of the cluster it is read from. */
  async find(
    kubeconfig: string,
    { endpoint, bucket, forcePathStyle }: Archive,
  ): Promise<ArchiveWay> {
    const { host: address, disableTls } = kopiaEndpoint(endpoint);
    const { hostname, port } = new URL(
      `${disableTls ? 'http' : 'https'}://${address}`,
    );
    if (INSIDE.test(hostname)) throw new CannotGoOnError(NOT_FROM_THERE);
    const found = await this.addressesOf(
      forcePathStyle === false ? `${bucket}.${hostname}` : hostname,
    );
    if (!found.length) {
      throw new CannotGoOnError(
        `The storage of this backup, ${hostname}, has no address Flui can find now, so it cannot be read from another cluster. Ask again.`,
      );
    }
    if (found.some((ip) => isIn(CLUSTER_RESERVED_CIDRS, ip))) {
      throw new CannotGoOnError(NOT_FROM_THERE);
    }
    const { addresses, unknown } = await this.installation.read();
    if (unknown.length) {
      throw new CannotGoOnError(
        `Flui does not know the address of the server ${unknown[0]}, so it cannot keep this copy away from it. Ask again when that name can be found.`,
      );
    }
    const way = {
      host: hostname,
      port: Number(port) || (disableTls ? 80 : 443),
    };
    const closed = guestExceptions(
      [...(await this.k8s.listNodeAddresses(kubeconfig)), ...addresses],
      process.env.FLUI_WG_POOL,
    );
    return found.some((ip) => isIn(closed, ip))
      ? { ...way, only: found.map((ip) => `${ip}/32`) }
      : { ...way, except: closed };
  }

  protected async addressesOf(host: string): Promise<string[]> {
    try {
      const answers = await lookup(host, { all: true, family: 4 });
      return [...new Set(answers.map((a) => a.address))];
    } catch {
      return [];
    }
  }
}

const isIn = (ranges: string[], ip: string): boolean =>
  ranges.some((range) => cidrContains(range, ip));
