import { repositoryOf } from '../common/utils/image-repository';
import { PGBACKREST_PLUGIN_IMAGES } from '../modules/postgres-ha/utils/pgbackrest-plugin.core';

/**
 * The upstream repository each image rebuilt in images/ stands in for. The
 * plugin's images come from the map that swaps them into its manifest; the
 * others are written here because their rebuilds start from source or
 * name the upstream only in a build argument, and the spec beside this file
 * holds them to the Dockerfiles and to the publishing workflow.
 */
export const REBUILT_IMAGE_UPSTREAMS: Readonly<Record<string, string>> = {
  'ghcr.io/flui-cloud/kopia': 'kopia/kopia',
  'ghcr.io/flui-cloud/kafka': 'apache/kafka',
  'ghcr.io/flui-cloud/postgres-documentdb':
    'ghcr.io/ferretdb/postgres-documentdb',
  'ghcr.io/flui-cloud/debezium-connect': 'quay.io/debezium/connect',
  'ghcr.io/flui-cloud/airflow': 'apache/airflow',
  'ghcr.io/flui-cloud/open-webui': 'ghcr.io/open-webui/open-webui',
  ...Object.fromEntries(
    Object.entries(PGBACKREST_PLUGIN_IMAGES).map(([upstream, rebuilt]) => [
      repositoryOf(rebuilt),
      repositoryOf(upstream),
    ]),
  ),
};
