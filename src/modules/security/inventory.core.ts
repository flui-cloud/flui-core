export type ComponentGroup = 'platform' | 'system' | 'catalog' | 'customer';

export interface PodView {
  namespace: string;
  name: string;
  labels: Record<string, string>;
  namespaceLabels: Record<string, string>;
  owner: { kind: string; name: string } | null;
  nodeName: string | null;
  containers: Array<{ name: string; image: string; imageID: string | null }>;
}

export interface InventoryItem {
  group: ComponentGroup;
  namespace: string;
  component: string;
  container: string;
  /** What the workload asked for, as written in its spec. */
  image: string;
  /** What the node actually runs; null until the container has started once. */
  digest: string | null;
  pods: number;
  nodes: string[];
}

const CATALOG_LABEL = 'flui.cloud/catalog-app';
const CATALOG_INSTALL_LABEL = 'flui.cloud/catalog-install';
const APP_ID_LABEL = 'flui-app-id';
const POD_TEMPLATE_HASH = 'pod-template-hash';

function isPlatformNamespace(labels: Record<string, string>): boolean {
  return (
    labels['app.kubernetes.io/managed-by'] === 'flui-cloud' ||
    labels['flui.cloud/scope'] === 'system'
  );
}

export function groupOf(pod: PodView): ComponentGroup {
  if (pod.labels[CATALOG_LABEL]) return 'catalog';
  if (pod.labels[APP_ID_LABEL]) return 'customer';
  if (isPlatformNamespace(pod.namespaceLabels)) return 'platform';
  return 'system';
}

/** The workload a pod belongs to, named as a person would: the Deployment, not its ReplicaSet. */
export function componentOf(pod: PodView): string {
  const installed = pod.labels[CATALOG_INSTALL_LABEL] ?? pod.labels.app;
  if (pod.labels[CATALOG_LABEL] && installed) return installed;
  if (pod.labels[APP_ID_LABEL])
    return pod.labels.app ?? pod.labels[APP_ID_LABEL];
  if (!pod.owner) return pod.name;
  const hash = pod.labels[POD_TEMPLATE_HASH];
  if (
    pod.owner.kind === 'ReplicaSet' &&
    hash &&
    pod.owner.name.endsWith(`-${hash}`)
  ) {
    return pod.owner.name.slice(0, -(hash.length + 1));
  }
  return pod.owner.name;
}

/** `docker.io/library/nginx@sha256:…` or a bare `sha256:…` → the digest. */
export function digestOf(imageID: string | null): string | null {
  const match = /sha256:[a-f0-9]{64}/.exec(imageID ?? '');
  return match ? match[0] : null;
}

/**
 * One line per component, container and running build, however many replicas
 * run it: a vulnerability in an image is one finding, not one per pod.
 */
export function buildInventory(pods: PodView[]): InventoryItem[] {
  const items = new Map<string, InventoryItem>();
  for (const pod of pods) {
    const group = groupOf(pod);
    const component = componentOf(pod);
    for (const container of pod.containers) {
      const digest = digestOf(container.imageID);
      const key = [
        group,
        pod.namespace,
        component,
        container.name,
        digest ?? container.image,
      ].join('|');
      const item = items.get(key) ?? {
        group,
        namespace: pod.namespace,
        component,
        container: container.name,
        image: container.image,
        digest,
        pods: 0,
        nodes: [],
      };
      item.pods += 1;
      if (pod.nodeName && !item.nodes.includes(pod.nodeName))
        item.nodes.push(pod.nodeName);
      items.set(key, item);
    }
  }
  const order: ComponentGroup[] = ['platform', 'system', 'catalog', 'customer'];
  return [...items.values()].sort(
    (a, b) =>
      order.indexOf(a.group) - order.indexOf(b.group) ||
      a.namespace.localeCompare(b.namespace) ||
      a.component.localeCompare(b.component) ||
      a.container.localeCompare(b.container),
  );
}
