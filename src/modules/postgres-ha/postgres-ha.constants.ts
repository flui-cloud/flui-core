export const CNPG_VERSION = '1.30.2';
export const CNPG_MANIFEST_URL = `https://github.com/cloudnative-pg/cloudnative-pg/releases/download/v${CNPG_VERSION}/cnpg-${CNPG_VERSION}.yaml`;
export const CNPG_NAMESPACE = 'cnpg-system';
export const CNPG_DEPLOYMENT = 'cnpg-controller-manager';
export const CNPG_API_VERSION = 'postgresql.cnpg.io/v1';
/**
 * The same Postgres major, Debian base and pgvector as Flui's own
 * `flui-postgres`, so a single instance can be copied into a highly available
 * one: its files name the version of an extension the image has to hold. The
 * operator's own default is a newer major, which cannot start on that data.
 * Fixed by digest: CloudNativePG rebuilds its images under the same tag.
 */
export const CNPG_POSTGRES_IMAGE =
  'ghcr.io/cloudnative-pg/postgresql:17.12-standard-trixie@sha256:7952707d4da68ed4ae7d2cc4e2d6f773536aac128409c09f55f4a1108b084ba1';
export const POSTGRES_HA_QUEUE = 'postgres-ha';
export const POSTGRES_HA_JOB_ACTIVATE = 'activate-database-ha';
/** The only range the copy may stream from. */
export { POD_NETWORK as CLUSTER_POD_NETWORK } from '../infrastructure/clusters/constants';

/**
 * A rolling restart hands the primary's role to a copy that confirmed every
 * write before restarting it: writes pause for seconds, not for the restart.
 */
export const CNPG_PRIMARY_UPDATE_METHOD = 'switchover';

/** The phase CloudNativePG reports once every instance serves and nothing is under way. */
export const CNPG_HEALTHY_PHASE = 'Cluster in healthy state';

/** The role the operator streams and rewinds with. */
export const CNPG_REPLICATION_USER = 'streaming_replica';
