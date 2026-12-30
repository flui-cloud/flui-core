/**
 * The ingress controller, allowed in by address because it cannot be selected.
 *
 * Traefik runs `hostNetwork: true` to bind :80/:443 on the node, and kube-router
 * never treats a host-networked pod as a policy peer — so no selector can match
 * it. Its packets source from the node's `flannel.1`/`cni0`, inside the pod
 * CIDR: k3s gives each node a `/24` of `10.42.0.0/16` and the CNI takes `.0`
 * and `.1`, handing pods `.2` upwards. Two addresses per node, never a pod's.
 *
 * Opening the whole `/16` instead was measured letting one tenancy reach
 * another's service, which is the sentence its fence exists to prevent.
 */
export const PROXY_SOURCE_CIDRS = Array.from(
  { length: 256 },
  (_, n) => `10.42.${n}.0/31`,
);

/**
 * The VNet range rides along as a hedge: the pod CIDR is what a live cluster
 * was measured to use, and this costs nothing if that holds and keeps an
 * application reachable if some provider or the overlay routes differently.
 */
export function proxySourceCidrs(
  nodeNetwork: string | undefined = process.env.FLUI_SUBNET_IP_RANGE,
): string[] {
  return [...PROXY_SOURCE_CIDRS, ...(nodeNetwork ? [nodeNetwork] : [])];
}
