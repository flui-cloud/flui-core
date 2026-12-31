import { connect } from 'node:net';
import { HOST_TOOLS_IMAGE } from '../../../../config/platform-images.config';
import { ClusterNodeEntity, NodeType } from '../entities/cluster-node.entity';

export const CLOSES_WITHIN_MS = 120_000;
/** For a server that never answered here, so its silence says nothing. */
export const UNSEEN_CLOSE_MS = 60_000;
const LOOK_EVERY_MS = 3_000;
const SILENT_LOOKS = 2;
const SSH_PORT = 22;

/** The first server shares its disk with the others, so it closes after them. */
export function closingOrder(nodes: ClusterNodeEntity[]): ClusterNodeEntity[] {
  const last = (n: ClusterNodeEntity) =>
    n.nodeType === NodeType.MASTER ? 1 : 0;
  return [...nodes].sort((a, b) => last(a) - last(b));
}

/**
 * A refused connection is an answer too: a server that is closing has stopped
 * its services already, and its kernel refuses until the very end.
 */
export function answers(
  host: string,
  port = SSH_PORT,
  timeoutMs = 3_000,
): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const said = (yes: boolean) => {
      socket.destroy();
      resolve(yes);
    };
    socket.setTimeout(timeoutMs, () => said(false));
    socket.once('connect', () => said(true));
    socket.once('error', (e: NodeJS.ErrnoException) =>
      said(e.code === 'ECONNREFUSED' || e.code === 'ECONNRESET'),
    );
  });
}

/** Resolves once the server has gone quiet, or when it has had long enough. */
export async function waitUntilClosed(
  heardBefore: boolean,
  isThere: () => Promise<boolean>,
  wait: (ms: number) => Promise<void>,
): Promise<'closed' | 'unseen' | 'late'> {
  if (!heardBefore) {
    await wait(UNSEEN_CLOSE_MS);
    return 'unseen';
  }
  let silent = 0;
  for (let waited = 0; waited < CLOSES_WITHIN_MS; waited += LOOK_EVERY_MS) {
    await wait(LOOK_EVERY_MS);
    silent = (await isThere()) ? 0 : silent + 1;
    if (silent === SILENT_LOOKS) return 'closed';
  }
  return 'late';
}

/**
 * Asks the operating system of a node to close. The request carries its own
 * end: one still waiting when the power is cut would otherwise turn the server
 * off again at its next start.
 */
export function closingJob(
  name: string,
  namespace: string,
  node: string,
  validUntil: Date,
): string {
  const until = Math.floor(validUntil.getTime() / 1000);
  return JSON.stringify({
    apiVersion: 'batch/v1',
    kind: 'Job',
    metadata: {
      name,
      namespace,
      labels: { 'flui.cloud/managed-by': 'flui-cloud' },
    },
    spec: {
      ttlSecondsAfterFinished: 60,
      backoffLimit: 0,
      template: {
        metadata: { labels: { 'flui.cloud/managed-by': 'flui-cloud' } },
        spec: {
          restartPolicy: 'Never',
          nodeSelector: { 'kubernetes.io/hostname': node },
          tolerations: [{ operator: 'Exists' }],
          hostPID: true,
          containers: [
            {
              name: 'close',
              image: HOST_TOOLS_IMAGE,
              securityContext: { privileged: true },
              command: ['sh', '-c'],
              args: [
                `[ "$(date +%s)" -lt ${until} ] || exit 0; nsenter -t 1 -m -u -i -n -p -- systemctl --no-block poweroff`,
              ],
            },
          ],
        },
      },
    },
  });
}
