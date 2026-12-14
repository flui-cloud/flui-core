import { STATIC_TRUE_IMAGE } from '../../../config/platform-images.config';

const RESOURCES = `          resources:
            requests:
              cpu: 10m
              memory: 16Mi
            limits:
              cpu: 50m
              memory: 64Mi`;

/**
 * A DaemonSet whose only job is to have already pulled the images the guided
 * path offers, on every node a guest can land on.
 *
 * This is what turns "about forty seconds" from a median into a promise. The
 * containers do nothing and exit; the kubelet keeps the layers. It is written as
 * initContainers precisely so the pod finishes and stops costing anything while
 * the images stay on disk.
 *
 * Each image runs a static `true` copied in beside it rather than a command of
 * its own: an image without a shell (Flui Lab is distroless) would otherwise
 * fail to start, and since init containers run in turn, every image after it
 * would never be pulled.
 *
 * It brings its own namespace: a workload cluster has no Flui system namespace.
 */
export function buildPrepullManifest(
  namespace: string,
  images: string[],
): string {
  const initContainers = [
    `        - name: noop
          image: ${STATIC_TRUE_IMAGE}
          command: ["cp", "/bin/busybox", "/noop/true"]
          volumeMounts:
            - name: noop
              mountPath: /noop
${RESOURCES}`,
    ...images.map(
      (image, i) => `        - name: pull-${i}
          image: ${image}
          command: ["/noop/true"]
          volumeMounts:
            - name: noop
              mountPath: /noop
${RESOURCES}`,
    ),
  ].join('\n');

  return `apiVersion: v1
kind: Namespace
metadata:
  name: ${namespace}
  labels:
    app.kubernetes.io/managed-by: flui
    flui.cloud/sandbox: "true"
---
apiVersion: apps/v1
kind: DaemonSet
metadata:
  name: sandbox-image-prepull
  namespace: ${namespace}
  labels:
    app.kubernetes.io/managed-by: flui
    flui.cloud/sandbox: "true"
spec:
  selector:
    matchLabels:
      app: sandbox-image-prepull
  template:
    metadata:
      labels:
        app: sandbox-image-prepull
        flui.cloud/sandbox: "true"
    spec:
      # A warm cache is worth nothing if warming it evicts a guest's workload.
      priorityClassName: system-node-critical
      tolerations:
        - operator: Exists
      volumes:
        - name: noop
          emptyDir:
            sizeLimit: 16Mi
      initContainers:
${initContainers}
      containers:
        - name: idle
          image: registry.k8s.io/pause:3.9
          resources:
            requests:
              cpu: 10m
              memory: 16Mi
            limits:
              cpu: 20m
              memory: 32Mi
`;
}
