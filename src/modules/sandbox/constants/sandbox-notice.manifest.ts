import { SandboxConfig } from '../sandbox.config';

export const NOTICE_NAMESPACE = 'flui-system';
export const NOTICE_NAME = 'flui-trial-notice';
export const NOTICE_KEY_SECRET = 'flui-trial-notice-key';
export const NOTICE_MIDDLEWARE_NAME = 'sandbox-notice';
export const HOLDING_MIDDLEWARE_NAME = 'flui-holding';
const NOTICE_ADDRESS = `http://${NOTICE_NAME}.${NOTICE_NAMESPACE}.svc.cluster.local/trial-notice`;
const LABELS = {
  'managed-by': 'flui-cloud',
  'flui-resource-type': 'trial-notice',
};

export function sandboxNoticeMiddlewareRef(namespace: string): string {
  return `${namespace}-${NOTICE_MIDDLEWARE_NAME}@kubernetescrd`;
}

/**
 * Sends every request to a guest app past the notice first. The forwarded
 * headers are Traefik's own, never the client's: the host they name is the one
 * the visit cookie is signed for.
 */
export function buildNoticeMiddleware(namespace: string): string {
  return JSON.stringify({
    apiVersion: 'traefik.io/v1alpha1',
    kind: 'Middleware',
    metadata: { name: NOTICE_MIDDLEWARE_NAME, namespace, labels: LABELS },
    spec: {
      forwardAuth: { address: NOTICE_ADDRESS, trustForwardHeader: false },
    },
  });
}

/** The last flui-authz release that has no holding page to answer with. */
const LAST_AUTHZ_WITHOUT_HOLDING = [0, 8, 2];

/** Whether the notice image answers `/holding`; a tag that is not a release, as in development, does. */
export function servesHoldingPage(image: string): boolean {
  const tag = image.slice(image.lastIndexOf(':') + 1);
  const release = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(tag);
  if (!release) return true;
  const version = release.slice(1).map(Number);
  for (let i = 0; i < 3; i++) {
    if (version[i] !== LAST_AUTHZ_WITHOUT_HOLDING[i]) {
      return version[i] > LAST_AUTHZ_WITHOUT_HOLDING[i];
    }
  }
  return false;
}

export function holdingMiddlewareRef(): string {
  return `${NOTICE_NAMESPACE}-${HOLDING_MIDDLEWARE_NAME}@kubernetescrd`;
}

/**
 * Answers for a guest app that has no copy answering, with a page that asks
 * again by itself instead of Traefik's bare error. It lives beside the notice
 * because Traefik takes an error page only from a service in the middleware's
 * own namespace; the areas' Ingresses may still name it from theirs. Traefik
 * keeps the original status, so a client still reads the 502 or 503.
 */
export function buildHoldingMiddleware(): string {
  return JSON.stringify({
    apiVersion: 'traefik.io/v1alpha1',
    kind: 'Middleware',
    metadata: {
      name: HOLDING_MIDDLEWARE_NAME,
      namespace: NOTICE_NAMESPACE,
      labels: LABELS,
    },
    spec: {
      errors: {
        status: ['502-503'],
        service: { name: NOTICE_NAME, port: 80 },
        query: '/holding?url={url}',
      },
    },
  });
}

export function buildNoticeKeySecret(key: string): string {
  return JSON.stringify({
    apiVersion: 'v1',
    kind: 'Secret',
    metadata: {
      name: NOTICE_KEY_SECRET,
      namespace: NOTICE_NAMESPACE,
      labels: LABELS,
    },
    type: 'Opaque',
    stringData: { key },
  });
}

export function buildNoticeService(): string {
  return JSON.stringify({
    apiVersion: 'v1',
    kind: 'Service',
    metadata: {
      name: NOTICE_NAME,
      namespace: NOTICE_NAMESPACE,
      labels: LABELS,
    },
    spec: {
      selector: { app: NOTICE_NAME },
      ports: [{ port: 80, targetPort: 8080 }],
    },
  });
}

/**
 * Two replicas because every guest app waits on it: with none running, Traefik
 * refuses the guest apps rather than serving them without the notice.
 */
export function buildNoticeDeployment(
  image: string,
  notice: SandboxConfig['notice'],
  allowMasterPlacement: boolean,
  holdingWindow: string | null = null,
  apiUrl: string | null = null,
): string {
  const env = [
    {
      name: 'NOTICE_KEY',
      valueFrom: { secretKeyRef: { name: NOTICE_KEY_SECRET, key: 'key' } },
    },
    { name: 'NOTICE_MINUTES', value: String(notice.minutes) },
    { name: 'NOTICE_TRY_URL', value: notice.tryUrl },
    ...(notice.abuseUrl
      ? [{ name: 'NOTICE_ABUSE_URL', value: notice.abuseUrl }]
      : []),
    ...(holdingWindow
      ? [{ name: 'HOLDING_WINDOW', value: holdingWindow }]
      : []),
    // Asked whether the space behind an address sleeps, and to wake it.
    ...(apiUrl ? [{ name: 'SPACES_API_URL', value: apiUrl }] : []),
    { name: 'PORT', value: '8080' },
  ];
  return JSON.stringify({
    apiVersion: 'apps/v1',
    kind: 'Deployment',
    metadata: {
      name: NOTICE_NAME,
      namespace: NOTICE_NAMESPACE,
      labels: LABELS,
    },
    spec: {
      replicas: 2,
      selector: { matchLabels: { app: NOTICE_NAME } },
      template: {
        metadata: { labels: { app: NOTICE_NAME, ...LABELS } },
        spec: {
          ...(allowMasterPlacement
            ? {
                tolerations: [
                  'node-role.kubernetes.io/control-plane',
                  'node-role.kubernetes.io/master',
                ].map((key) => ({
                  key,
                  operator: 'Exists',
                  effect: 'NoSchedule',
                })),
              }
            : {}),
          // The image runs as the named user `node`; Kubernetes can only check
          // a number against runAsNonRoot.
          securityContext: {
            runAsNonRoot: true,
            runAsUser: 1000,
            runAsGroup: 1000,
          },
          containers: [
            {
              name: NOTICE_NAME,
              image,
              ports: [{ containerPort: 8080 }],
              env,
              resources: {
                requests: { cpu: '10m', memory: '48Mi' },
                limits: { cpu: '200m', memory: '128Mi' },
              },
              securityContext: {
                allowPrivilegeEscalation: false,
                readOnlyRootFilesystem: true,
                capabilities: { drop: ['ALL'] },
              },
              readinessProbe: {
                httpGet: { path: '/healthz', port: 8080 },
                initialDelaySeconds: 3,
                periodSeconds: 5,
              },
            },
          ],
        },
      },
    },
  });
}
