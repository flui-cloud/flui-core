import { ConflictException, Injectable } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import * as k8s from '@kubernetes/client-node';
import { KubernetesService } from '../../infrastructure/shared/services/kubernetes.service';
import { SAFE_NAME } from '../utils/manifest-render.util';
import {
  HeldFile,
  MANIFEST_DIR,
  parseReadLogs,
  readScript,
} from './manifest-master.read';
import { HOST_TOOLS_IMAGE } from '../../../config/platform-images.config';
import {
  BACKUP_DIR,
  LOCK_DIR,
  STAGING_DIR,
  removeScript,
  replaceValuesScript,
  restoreScript,
} from './manifest-master.scripts';

export type { HeldFile } from './manifest-master.read';
export {
  WITHHELD_BY_HISTORY,
  parseReadLogs,
  readScript,
} from './manifest-master.read';
export {
  BACKUP_DIR,
  replaceValuesScript,
  restoreScript,
} from './manifest-master.scripts';
const JOB_NAMESPACE = 'flui-local-storage';
const FALLBACK_JOB_NAMESPACE = 'kube-system';
const JOB_TIMEOUT_MS = 180_000;
const JOB_POLL_MS = 2_000;

export interface FileToWrite {
  name: string;
  content: string;
  expectCurrentSha?: string;
}

/**
 * The only part of a manifest refresh that touches the master.
 *
 * Two jobs, neither privileged and neither taking the host's process namespace:
 * a `hostPath` mount of the one directory is all either needs. The first never
 * returns the content of a file that may carry a secret, since its output
 * travels through pod logs. The second writes, and only after every digest
 * still matches.
 */
@Injectable()
export class ManifestMasterService {
  constructor(private readonly kubernetesService: KubernetesService) {}

  /**
   * @param withhold files whose templates name a secret variable, on top of
   *   {@link WITHHELD_BY_HISTORY}; `'all'` returns digests only.
   */
  async read(
    kubeconfig: string,
    node: string,
    withhold: Iterable<string> | 'all' = [],
  ): Promise<Map<string, HeldFile>> {
    const logs = await this.runJob(
      kubeconfig,
      node,
      'flui-manifest-read',
      readScript(withhold),
      false,
    );
    return parseReadLogs(logs);
  }

  /**
   * Every digest is checked before anything moves, the new files are staged
   * outside the directory k3s watches, and only then renamed into place. k3s
   * applies whatever appears in that directory as eagerly as it applies a whole
   * file, so a file must never exist there in a half-written state.
   */
  async write(
    kubeconfig: string,
    node: string,
    planId: string,
    files: FileToWrite[],
  ): Promise<string[]> {
    const payload = files
      .map(
        (f) =>
          `${f.name} ${f.expectCurrentSha ?? '-'} ${Buffer.from(f.content, 'utf8').toString('base64')}`,
      )
      .join('\n');

    const script = [
      'set -e',
      `PLAN=${planId}`,
      `mkdir ${LOCK_DIR} 2>/dev/null || { echo "LOCKED"; exit 0; }`,
      `trap 'rmdir ${LOCK_DIR} 2>/dev/null || true' EXIT`,
      `STAGE=${STAGING_DIR}/$PLAN`,
      `BACK=${BACKUP_DIR}/$PLAN`,
      'rm -rf "$STAGE"; mkdir -p "$STAGE" "$BACK"',
      'while read -r name expect body; do',
      '  [ -n "$name" ] || continue',
      `  target=${MANIFEST_DIR}/$name`,
      '  if [ "$expect" = "-" ]; then',
      '    [ -e "$target" ] && { echo "CONFLICT $name appeared"; exit 1; }',
      '  else',
      '    actual=$(sha256sum "$target" 2>/dev/null | cut -d" " -f1)',
      '    [ "$actual" = "$expect" ] || { echo "CONFLICT $name changed"; exit 1; }',
      '  fi',
      '  echo "$body" | base64 -d > "$STAGE/$name"',
      'done < /flui/payload',
      'while read -r name expect body; do',
      '  [ -n "$name" ] || continue',
      `  target=${MANIFEST_DIR}/$name`,
      '  [ -e "$target" ] && cp "$target" "$BACK/$name"',
      '  mv "$STAGE/$name" "$target"',
      '  echo "WROTE $name"',
      'done < /flui/payload',
      'rm -rf "$STAGE"',
    ].join('\n');

    const logs = await this.runJob(
      kubeconfig,
      node,
      'flui-manifest-write',
      script,
      true,
      payload,
    );
    if (logs.includes('LOCKED')) {
      throw new ConflictException(
        `Another refresh holds the lock on the master. Wait for it, or remove ${LOCK_DIR} if it is stale.`,
      );
    }
    const conflict = logs
      .split('\n')
      .find((l) => l.trim().startsWith('CONFLICT '));
    if (conflict) {
      throw new ConflictException(
        `${conflict.trim().slice('CONFLICT '.length)} on the master while applying. Nothing was written; run the dry run again.`,
      );
    }
    return logs
      .split('\n')
      .filter((l) => l.trim().startsWith('WROTE '))
      .map((l) => l.trim().slice('WROTE '.length));
  }

  /**
   * Replaces the value of named keys in a manifest that carries a Secret, in
   * place and in one move, without the values or the file ever reaching a log.
   * The values travel as a Secret mounted into the job. No copy of the previous
   * file is kept: the point of changing these values is that the old ones stop
   * existing on the master.
   */
  async replaceSecretValues(
    kubeconfig: string,
    node: string,
    file: string,
    values: Record<string, string>,
  ): Promise<string[]> {
    if (!SAFE_NAME.test(file)) throw new Error(`Unsafe manifest name: ${file}`);
    const keys = Object.keys(values);
    if (!keys.every((k) => /^[A-Za-z][A-Za-z0-9_-]*$/.test(k))) {
      throw new Error(
        'Secret keys must be letters, digits, underscores and hyphens',
      );
    }
    const logs = await this.runJob(
      kubeconfig,
      node,
      'flui-secret-values',
      replaceValuesScript(file, keys),
      true,
      values,
    );
    if (logs.includes('LOCKED')) {
      throw new ConflictException(
        `Another change holds the lock on the master. Wait for it, or remove ${LOCK_DIR} if it is stale.`,
      );
    }
    const missing = logs
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.startsWith('MISSING ') || l === 'NOFILE');
    if (missing.length) {
      throw new ConflictException(
        `${file} on the master does not carry ${missing.join(', ')}; nothing was changed.`,
      );
    }
    return logs
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.startsWith('REPLACED '))
      .map((l) => l.slice('REPLACED '.length));
  }

  /**
   * Undoes a write: every file the plan replaced comes back from its backup,
   * and every file it added is removed. K3s re-applies what it finds, so the
   * workloads return to the templates they ran before.
   */
  async restore(
    kubeconfig: string,
    node: string,
    planId: string,
    names: string[],
  ): Promise<string[]> {
    const unsafe = names.find((n) => !SAFE_NAME.test(n));
    if (unsafe || !SAFE_NAME.test(`${planId}.yaml`)) {
      throw new Error(
        `Refusing to restore an unexpected name: ${unsafe ?? planId}`,
      );
    }
    const script = restoreScript(planId, names);
    const logs = await this.runJob(
      kubeconfig,
      node,
      'flui-manifest-restore',
      script,
      true,
    );
    if (logs.includes('LOCKED')) {
      throw new ConflictException(
        `Another refresh holds the lock on the master, so the files were not put back. Remove ${LOCK_DIR} if it is stale and restore from ${BACKUP_DIR}/${planId}.`,
      );
    }
    return logs
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.startsWith('RESTORED ') || l.startsWith('REMOVED '));
  }

  /** Takes files off the master, each only while it is still the one planned. */
  async remove(
    kubeconfig: string,
    node: string,
    planId: string,
    files: Array<{ name: string; sha: string }>,
  ): Promise<string[]> {
    const unsafe = files.find(
      (f) => !SAFE_NAME.test(f.name) || !/^[0-9a-f]{64}$/.test(f.sha),
    );
    if (unsafe) throw new Error(`Refusing to remove ${unsafe.name}`);
    const logs = await this.runJob(
      kubeconfig,
      node,
      'flui-manifest-remove',
      removeScript(planId, files),
      true,
    );
    const lines = logs.split('\n').map((l) => l.trim());
    if (lines.includes('LOCKED')) {
      throw new ConflictException(
        `Another refresh holds the lock on the master. Wait for it, or remove ${LOCK_DIR} if it is stale.`,
      );
    }
    const conflict = lines.find((l) => l.startsWith('CONFLICT '));
    if (conflict) {
      throw new ConflictException(
        `${conflict.slice('CONFLICT '.length)} on the master while applying. No file was removed; run the dry run again.`,
      );
    }
    return lines
      .filter((l) => l.startsWith('REMOVED '))
      .map((l) => l.slice('REMOVED '.length));
  }

  private async runJob(
    kubeconfig: string,
    node: string,
    prefix: string,
    script: string,
    writable: boolean,
    payload?: string | Record<string, string>,
  ): Promise<string> {
    const name = `${prefix}-${Date.now()}-${randomBytes(3).toString('hex')}`;
    const payloadKind = typeof payload === 'string' ? 'ConfigMap' : 'Secret';
    const namespace = await this.jobNamespace(kubeconfig);

    try {
      if (payload !== undefined) {
        await this.kubernetesService.applyManifest(
          kubeconfig,
          this.payloadManifest(name, namespace, payload),
        );
      }
      await this.kubernetesService.applyManifest(
        kubeconfig,
        this.jobManifest(
          name,
          namespace,
          node,
          script,
          writable,
          payload === undefined ? undefined : payloadKind,
        ),
      );
      await this.awaitJob(kubeconfig, name, namespace);
      return await this.readJobLogs(kubeconfig, name, namespace);
    } finally {
      await this.kubernetesService
        .deleteResource(kubeconfig, 'Job', name, namespace)
        .catch(() => undefined);
      if (payload !== undefined) {
        await this.kubernetesService
          .deleteResource(kubeconfig, payloadKind, name, namespace)
          .catch(() => undefined);
      }
    }
  }

  /**
   * `flui-local-storage` where the cluster has it; `kube-system` on a master
   * installed before that namespace existed.
   */
  async jobNamespace(kubeconfig: string): Promise<string> {
    try {
      const ns = await this.kubernetesService.readObject(
        kubeconfig,
        'v1',
        'Namespace',
        JOB_NAMESPACE,
      );
      return ns ? JOB_NAMESPACE : FALLBACK_JOB_NAMESPACE;
    } catch {
      return FALLBACK_JOB_NAMESPACE;
    }
  }

  private payloadManifest(
    name: string,
    namespace: string,
    payload: string | Record<string, string>,
  ): string {
    if (typeof payload !== 'string') {
      return JSON.stringify({
        apiVersion: 'v1',
        kind: 'Secret',
        metadata: { name, namespace },
        type: 'Opaque',
        stringData: payload,
      });
    }
    const indented = payload
      .split('\n')
      .map((l) => `    ${l}`)
      .join('\n');
    return [
      'apiVersion: v1',
      'kind: ConfigMap',
      'metadata:',
      `  name: ${name}`,
      `  namespace: ${namespace}`,
      'data:',
      '  payload: |',
      indented,
      '',
    ].join('\n');
  }

  /**
   * A hostPath mount of the one directory, and nothing else.
   *
   * The privileged + `hostPID` + `nsenter` shape used elsewhere in this module
   * exists there to borrow the host's `sed` and `python3`. Nothing here needs a
   * host binary, so taking the host's process namespace and full privilege for
   * convenience would be a cost paid for nothing.
   */
  private jobManifest(
    name: string,
    namespace: string,
    node: string,
    script: string,
    writable: boolean,
    payloadKind?: 'ConfigMap' | 'Secret',
  ): string {
    const lines = [
      'apiVersion: batch/v1',
      'kind: Job',
      'metadata:',
      `  name: ${name}`,
      `  namespace: ${namespace}`,
      '  labels:',
      '    flui.cloud/managed-by: flui-cloud',
      '    flui-resource-type: manifest-refresh',
      'spec:',
      '  ttlSecondsAfterFinished: 120',
      '  backoffLimit: 0',
      '  template:',
      '    metadata:',
      '      labels:',
      '        flui.cloud/managed-by: flui-cloud',
      `        flui-manifest-job: ${name}`,
      '    spec:',
      '      restartPolicy: Never',
      '      nodeSelector:',
      `        kubernetes.io/hostname: ${node}`,
      '      tolerations:',
      '      - key: node-role.kubernetes.io/control-plane',
      '        operator: Exists',
      '        effect: NoSchedule',
      '      - key: node-role.kubernetes.io/master',
      '        operator: Exists',
      '        effect: NoSchedule',
      '      volumes:',
      '      - name: server',
      '        hostPath:',
      '          path: /var/lib/rancher/k3s/server',
      '          type: Directory',
    ];
    if (payloadKind === 'ConfigMap') {
      lines.push(
        '      - name: payload',
        '        configMap:',
        `          name: ${name}`,
      );
    } else if (payloadKind === 'Secret') {
      lines.push(
        '      - name: payload',
        '        secret:',
        `          secretName: ${name}`,
      );
    }
    lines.push(
      '      containers:',
      '      - name: refresh',
      `        image: ${HOST_TOOLS_IMAGE}`,
      '        volumeMounts:',
      '        - name: server',
      '          mountPath: /var/lib/rancher/k3s/server',
      `          readOnly: ${writable ? 'false' : 'true'}`,
    );
    if (payloadKind) {
      lines.push(
        '        - name: payload',
        '          mountPath: /flui',
        '          readOnly: true',
      );
    }
    lines.push(
      '        command: ["sh","-c"]',
      '        args:',
      '        - |',
      ...script.split('\n').map((l) => `          ${l}`),
      '',
    );
    return lines.join('\n');
  }

  private async awaitJob(
    kubeconfig: string,
    name: string,
    namespace: string,
  ): Promise<void> {
    const start = Date.now();
    while (Date.now() - start < JOB_TIMEOUT_MS) {
      const job = await this.kubernetesService.getResource(
        kubeconfig,
        'Job',
        name,
        namespace,
      );
      if ((job?.status?.succeeded ?? 0) > 0) return;
      if ((job?.status?.failed ?? 0) > 0) {
        const logs = await this.readJobLogs(kubeconfig, name, namespace).catch(
          () => '',
        );
        throw new Error(
          `The job on the master failed. ${logs.split('\n').filter(Boolean).slice(-3).join(' ')}`.trim(),
        );
      }
      await new Promise((r) => setTimeout(r, JOB_POLL_MS));
    }
    throw new Error('The job on the master did not finish in time.');
  }

  private async readJobLogs(
    kubeconfig: string,
    name: string,
    namespace: string,
  ): Promise<string> {
    const kc = this.kubernetesService.makeKubeConfig(kubeconfig);
    const coreApi = kc.makeApiClient(k8s.CoreV1Api);
    const pods = await coreApi.listNamespacedPod({
      namespace,
      labelSelector: `flui-manifest-job=${name}`,
    });
    const podName = pods.items?.[0]?.metadata?.name;
    if (!podName) throw new Error(`no pod found for job ${name}`);
    return this.kubernetesService.getPodLogs(kubeconfig, podName, namespace);
  }
}
