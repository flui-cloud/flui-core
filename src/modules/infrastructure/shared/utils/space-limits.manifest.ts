export interface SpaceLimits {
  quotaName: string;
  limitRangeName: string;
  labels: Record<string, string>;
  annotations?: Record<string, string>;
  /** What the whole space may take, by quota key. */
  hard: Record<string, string>;
  /** What a container that declares nothing gets, and the most any may ask for. */
  container: {
    default: Record<string, string>;
    defaultRequest: Record<string, string>;
    max?: Record<string, string>;
  };
  /** The largest volume. */
  volumeMax: string;
}

const block = (indent: number, values: Record<string, string>) =>
  Object.entries(values)
    .map(([key, value]) => `${' '.repeat(indent)}${key}: "${value}"`)
    .join('\n');

const labelBlock = (labels: Record<string, string>) =>
  ['    app.kubernetes.io/managed-by: flui', block(4, labels)]
    .filter(Boolean)
    .join('\n');

/**
 * A ResourceQuota caps the space; a LimitRange gives every container a ceiling
 * and a floor. Both are needed: without the LimitRange a single pod with no
 * limits of its own would swallow the whole quota, and a pod with no requests at
 * all would be admitted against a quota that counts requests.
 */
export function buildSpaceLimits(
  namespace: string,
  limits: SpaceLimits,
): string {
  const { container } = limits;
  return `apiVersion: v1
kind: ResourceQuota
metadata:
  name: ${limits.quotaName}
  namespace: ${namespace}
  labels:
${labelBlock(limits.labels)}
${limits.annotations ? `  annotations:\n${block(4, limits.annotations)}\n` : ''}spec:
  hard:
${block(4, limits.hard)}
    services.nodeports: "0"
    services.loadbalancers: "0"
---
apiVersion: v1
kind: LimitRange
metadata:
  name: ${limits.limitRangeName}
  namespace: ${namespace}
  labels:
${labelBlock(limits.labels)}
spec:
  limits:
    - type: Container
      default:
${block(8, container.default)}
      defaultRequest:
${block(8, container.defaultRequest)}
${container.max ? `      max:\n${block(8, container.max)}\n` : ''}    - type: PersistentVolumeClaim
      max:
        storage: "${limits.volumeMax}"
`;
}
