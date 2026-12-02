import * as platformImages from './platform-images.config';
import { PIRAEUS_IMAGE_DIGESTS } from '../modules/replicated-volumes/utils/piraeus-images';
import { PGBACKREST_PLUGIN_IMAGE_DIGESTS } from '../modules/postgres-ha/utils/pgbackrest-plugin.core';
import { CNPG_OPERATOR_IMAGE_DIGEST } from '../modules/postgres-ha/utils/cnpg-images';
import {
  CNPG_POSTGRES_IMAGE,
  CNPG_VERSION,
} from '../modules/postgres-ha/postgres-ha.constants';
import { DEFAULT_PGBOUNCER_IMAGE } from '../modules/applications/utils/db-pooler.core';
import { KOPIA_IMAGE } from '../modules/backups/utils/kopia-repository.util';

const withDigests = (digests: Record<string, string>): string[] =>
  Object.entries(digests).map(([image, digest]) => `${image}@${digest}`);

/**
 * Every third-party image the API itself runs on a cluster, by tag and digest.
 * The bootstrap manifests and the catalog are listed separately; together they
 * are what a release can put on a cluster.
 */
export function platformImageInventory(): string[] {
  return [
    ...new Set([
      ...Object.values(platformImages),
      ...withDigests(PIRAEUS_IMAGE_DIGESTS),
      ...withDigests(PGBACKREST_PLUGIN_IMAGE_DIGESTS),
      `ghcr.io/cloudnative-pg/cloudnative-pg:${CNPG_VERSION}@${CNPG_OPERATOR_IMAGE_DIGEST}`,
      CNPG_POSTGRES_IMAGE,
      DEFAULT_PGBOUNCER_IMAGE,
      KOPIA_IMAGE,
    ]),
  ].sort((a, b) => a.localeCompare(b));
}

const IMAGE_LINE = /^\s*(?:-\s+)?image:\s*['"]?([^'"\s#]+)/;

/** The images a set of manifest files declares, leaving out templated ones. */
export function manifestImages(contents: string[]): string[] {
  const out = new Set<string>();
  for (const content of contents) {
    for (const line of content.split('\n')) {
      const ref = IMAGE_LINE.exec(line)?.[1];
      if (ref && !ref.includes('${')) out.add(ref);
    }
  }
  return [...out].sort((a, b) => a.localeCompare(b));
}
