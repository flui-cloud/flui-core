import {
  MARIADB_SHIPPER_11_IMAGE,
  MARIADB_SHIPPER_12_IMAGE,
} from '../../../config/platform-images.config';

const serverMajor = (version?: string | null): number | null =>
  Number(/^\d+/.exec(version ?? '')?.[0]) || null;

/**
 * The companion for a MariaDB of this image. A shipper older than its server
 * ships none of its changes, and one as old as it reads its files best.
 * `MARIADB_SHIPPER_IMAGE` puts another one in its place, for every server.
 */
export function mariadbShipperImage(
  serverImage: string | null | undefined,
  /** What the server said of itself, when it was asked: an image named by its content alone does not. */
  serverVersion?: string | null,
): string {
  const chosen = process.env.MARIADB_SHIPPER_IMAGE?.trim();
  if (chosen) return chosen;
  const tag = /:([^/:]+)$/.exec((serverImage ?? '').split('@')[0])?.[1];
  const major = serverMajor(serverVersion) ?? serverMajor(tag);
  return major && major < 12
    ? MARIADB_SHIPPER_11_IMAGE
    : MARIADB_SHIPPER_12_IMAGE;
}

/** One pinned by its content is asked of the registry only when the server has never seen it. */
export function shipperPullPolicy(image: string): 'Always' | 'IfNotPresent' {
  return image.includes('@sha256:') ? 'IfNotPresent' : 'Always';
}
