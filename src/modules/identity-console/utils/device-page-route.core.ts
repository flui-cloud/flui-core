import { createHash } from 'node:crypto';

export const DEVICE_PAGE_PATH = '/api/v1/device-setup';
export const DEVICE_PAGE_ROUTE_NAME = 'device-setup-page';
export const DEVICE_PAGE_HASH_ANNOTATION = 'flui.cloud/route-hash';
/** Above the provider's own routes, whose default priority is the length of their rule. */
export const DEVICE_PAGE_PRIORITY = 1_000;
const FLUI_API = { namespace: 'flui-system', name: 'flui-api', port: 3000 };

/**
 * One page of the API answered at every name of the identity provider: a
 * browser binds a device to the address it is asked at. Written from here and
 * not only by the installer, because a domain given after the installation
 * serves the provider through routes no manifest knows of.
 */
export function devicePageRoute(hosts: string[]): Record<string, unknown> {
  const byHost = hosts.map((h) => `Host(\`${h}\`)`).join(' || ');
  const spec = {
    entryPoints: ['websecure'],
    routes: [
      {
        match: `(${byHost}) && PathPrefix(\`${DEVICE_PAGE_PATH}\`)`,
        kind: 'Rule',
        priority: DEVICE_PAGE_PRIORITY,
        services: [{ name: FLUI_API.name, port: FLUI_API.port }],
      },
    ],
    tls: {},
  };
  return {
    apiVersion: 'traefik.io/v1alpha1',
    kind: 'IngressRoute',
    metadata: {
      name: DEVICE_PAGE_ROUTE_NAME,
      namespace: FLUI_API.namespace,
      labels: {
        'app.kubernetes.io/managed-by': 'flui',
        'flui.cloud/managed': 'true',
        'flui.cloud/component': DEVICE_PAGE_ROUTE_NAME,
      },
      annotations: {
        [DEVICE_PAGE_HASH_ANNOTATION]: createHash('sha256')
          .update(JSON.stringify(spec))
          .digest('hex')
          .slice(0, 16),
      },
    },
    spec,
  };
}
