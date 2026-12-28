/** The ceiling a container gets when it declares none of its own. */
export const WORKLOAD_EPHEMERAL_DEFAULT = '8Gi';

/**
 * Explicit, because a LimitRange copies `default` into `defaultRequest` when the
 * latter is left out — and an 8Gi request would fit eight pods on a node with
 * 71GiB to give. Measured on a real node: the kubelet rotates container logs at
 * 10Mi and keeps five of them, so an idle container can hold 50Mi of logs; the
 * request sits clear of that, or a quiet pod would be ranked for eviction
 * beside a genuine runaway when the node fills.
 */
export const WORKLOAD_EPHEMERAL_REQUEST = '256Mi';
