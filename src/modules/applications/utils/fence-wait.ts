import { dump } from 'js-yaml';
import { NODE_PROBE_IMAGE } from '../../../config/platform-images.config';
import { FENCE_WAIT_NAME } from '../../infrastructure/shared/utils/fence-wait-problem.util';

export { FENCE_WAIT_NAME };

/**
 * The rules of a space reach a new pod about a second after it starts, and a
 * connection made before then outlives them. So nothing of a temporary
 * instance runs until two things a pod without rules can always reach have
 * stopped answering: the Kubernetes API, and the kubelet of the server the pod
 * is on. The API alone proves nothing, since a control server that is down
 * looks the same; the kubelet is up wherever a pod starts. Where the rules are
 * not enforced at all, the pod stays here instead of running open.
 */
const WAIT = [
  '[ -n "$FLUI_NODE_IP" ] && [ -n "$KUBERNETES_SERVICE_HOST" ] || exit 1',
  'answers() { nc -w 1 "$1" "$2" </dev/null >/dev/null 2>&1; }',
  'closed=0',
  'while [ $closed -lt 3 ]; do',
  '  if answers "$FLUI_NODE_IP" 10250 || answers "$KUBERNETES_SERVICE_HOST" "$KUBERNETES_SERVICE_PORT"; then closed=0; else closed=$((closed+1)); fi',
  '  sleep 0.2',
  'done',
].join('\n');

export function fenceWaitContainer() {
  return {
    name: FENCE_WAIT_NAME,
    image: NODE_PROBE_IMAGE,
    imagePullPolicy: 'IfNotPresent',
    command: ['/bin/sh', '-c', WAIT],
    env: [
      {
        name: 'FLUI_NODE_IP',
        valueFrom: { fieldRef: { fieldPath: 'status.hostIP' } },
      },
    ],
    securityContext: {
      runAsUser: 65534,
      runAsNonRoot: true,
      allowPrivilegeEscalation: false,
      capabilities: { drop: ['ALL'] },
    },
    resources: {
      requests: { cpu: '10m', memory: '16Mi' },
      limits: { cpu: '100m', memory: '32Mi' },
    },
  };
}

/** For the templates that write their pods as text, under `initContainers:`. */
export function fenceWaitLines(): string[] {
  return dump([fenceWaitContainer()], { lineWidth: -1 })
    .trimEnd()
    .split('\n')
    .map((line) => (line ? `        ${line}` : line));
}
