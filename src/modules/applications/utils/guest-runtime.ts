import { loadSandboxConfig } from '../../sandbox/sandbox.config';
import { FluiStorageClass } from '../../infrastructure/clusters/constants/storage-conventions';
import { REPLICATED_STORAGE_CLASS } from '../../replicated-volumes/replicated-volumes.constants';
import type { ApplicationEntity } from '../entities/application.entity';

/** The application as it is rendered on the guests' cluster: with the guest runtime baseline. */
export function withGuestRuntime<
  T extends Pick<ApplicationEntity, 'clusterId' | 'securityContext'>,
>(app: T, sandboxClusterId: string | null = loadSandboxConfig().clusterId): T {
  if (!sandboxClusterId || app.clusterId !== sandboxClusterId) return app;
  return {
    ...app,
    securityContext: { ...app.securityContext, guestBaseline: true },
  };
}

/**
 * The volumes of a new application on the guests' cluster go to the node's own
 * storage: the byte ceiling of a guest's space is enforced there and nowhere
 * else, and the default kind would let one guest fill the disk of all.
 */
export function withGuestStorage<T extends { storageClass?: string }>(
  volumes: readonly T[],
  clusterId: string,
  sandboxClusterId: string | null = loadSandboxConfig().clusterId,
): T[] {
  if (!sandboxClusterId || clusterId !== sandboxClusterId) return [...volumes];
  return volumes.map((volume) => ({
    ...volume,
    storageClass: volume.storageClass ?? FluiStorageClass.LOCAL,
  }));
}

/**
 * The volumes of a temporary instance whose disk ceiling must hold: on the
 * node's own storage, where Flui can stop them. A replicated volume is a disk
 * of its own and cannot outgrow its size.
 */
export function withHeldStorage<T extends { storageClass?: string }>(
  volumes: readonly T[],
): T[] {
  return volumes.map((volume) => ({
    ...volume,
    storageClass:
      volume.storageClass === REPLICATED_STORAGE_CLASS
        ? REPLICATED_STORAGE_CLASS
        : FluiStorageClass.LOCAL,
  }));
}

export const EGRESS_BANDWIDTH_ANNOTATION = 'kubernetes.io/egress-bandwidth';
const DEFAULT_GUEST_EGRESS = '20M';
const BANDWIDTH = /^\d+(\.\d+)?[KMG]?$/;

/**
 * How fast a guest's pod may send, enforced by the CNI bandwidth plugin k3s
 * ships. A trial is a look at Flui, not a place to send mail or traffic from;
 * `off` lifts it, and a value that is not a rate keeps the default rather
 * than turning the ceiling into none.
 */
export function guestEgressBandwidth(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const raw = env.SANDBOX_EGRESS_BANDWIDTH?.trim();
  if (raw === 'off') return null;
  return raw && BANDWIDTH.test(raw) ? raw : DEFAULT_GUEST_EGRESS;
}
