import * as yaml from 'js-yaml';
import { HOST_TOOLS_IMAGE } from '../../config/platform-images.config';
import {
  SUC_NAMESPACE,
  SUC_SERVICE_ACCOUNT,
} from '../platform-updates/utils/k3s-plans.util';
import {
  baselineVersion,
  nodeBaselineScript,
  rebootScript,
  rebootVersion,
} from './node-maintenance.scripts';

export const BASELINE_PLAN = 'flui-node-baseline';
export const BASELINE_SECRET = 'flui-node-baseline';
export const REBOOT_SERVER_PLAN = 'flui-node-reboot-server';
export const REBOOT_AGENT_PLAN = 'flui-node-reboot-agent';
export const REBOOT_SECRET = 'flui-node-reboot';
export const REBOOT_LABEL = 'flui.cloud/reboot-required';
export const WAS_SCHEDULABLE_ANNOTATION = 'flui.cloud/reboot-was-schedulable';
export const REBOOT_DRAIN_TIMEOUT = '15m';

const CONTROL_PLANE = 'node-role.kubernetes.io/control-plane';

const PROVENANCE = {
  'app.kubernetes.io/managed-by': 'flui-cloud',
  'flui.cloud/managed': 'true',
  'flui.cloud/scope': 'system',
  'flui.cloud/owner-kind': 'platform',
  'flui.cloud/owner-id': 'flui-core',
};

type Doc = Record<string, unknown>;

const ALL_TAINTS = [{ operator: 'Exists' }];

function secret(name: string, file: string, content: string): Doc {
  return {
    apiVersion: 'v1',
    kind: 'Secret',
    metadata: { name, namespace: SUC_NAMESPACE, labels: PROVENANCE },
    type: 'Opaque',
    stringData: { [file]: content },
  };
}

function plan(name: string, spec: Doc): Doc {
  return {
    apiVersion: 'upgrade.cattle.io/v1',
    kind: 'Plan',
    metadata: {
      name,
      namespace: SUC_NAMESPACE,
      labels: { ...PROVENANCE, 'flui.cloud/node-maintenance': 'true' },
    },
    spec: { serviceAccountName: SUC_SERVICE_ACCOUNT, ...spec },
  };
}

function hostRun(secretName: string, file: string): Doc {
  return {
    image: HOST_TOOLS_IMAGE,
    command: ['chroot', '/host'],
    args: ['sh', `/run/system-upgrade/secrets/${secretName}/${file}`],
  };
}

const secretMount = (name: string) => [
  { name, path: `/host/run/system-upgrade/secrets/${name}` },
];

export function baselineManifest(now: Date): string {
  const script = nodeBaselineScript();
  const docs: Doc[] = [
    secret(BASELINE_SECRET, 'baseline.sh', script),
    plan(BASELINE_PLAN, {
      concurrency: 1,
      version: baselineVersion(script, now),
      nodeSelector: {
        matchExpressions: [
          { key: 'kubernetes.io/os', operator: 'In', values: ['linux'] },
        ],
      },
      tolerations: ALL_TAINTS,
      secrets: secretMount(BASELINE_SECRET),
      upgrade: hostRun(BASELINE_SECRET, 'baseline.sh'),
    }),
  ];
  return docs.map((d) => yaml.dump(d, { lineWidth: -1 })).join('---\n');
}

/**
 * The server is cordoned and never drained, as for a K3s upgrade: on a
 * one-server cluster a drain would evict the API and the database it serves.
 * Agents are drained. Both plans are exclusive, so only one node of the
 * cluster reboots at a time.
 */
export function rebootManifest(now: Date): string {
  const version = rebootVersion(now);
  const marked = { key: REBOOT_LABEL, operator: 'In', values: ['true'] };
  const docs: Doc[] = [
    secret(REBOOT_SECRET, 'reboot.sh', rebootScript()),
    plan(REBOOT_SERVER_PLAN, {
      concurrency: 1,
      exclusive: true,
      version,
      nodeSelector: {
        matchExpressions: [
          marked,
          { key: CONTROL_PLANE, operator: 'In', values: ['true'] },
        ],
      },
      tolerations: ALL_TAINTS,
      cordon: true,
      secrets: secretMount(REBOOT_SECRET),
      upgrade: hostRun(REBOOT_SECRET, 'reboot.sh'),
    }),
    plan(REBOOT_AGENT_PLAN, {
      concurrency: 1,
      exclusive: true,
      version,
      nodeSelector: {
        matchExpressions: [
          marked,
          { key: CONTROL_PLANE, operator: 'DoesNotExist' },
        ],
      },
      tolerations: ALL_TAINTS,
      drain: {
        force: true,
        ignoreDaemonSets: true,
        deleteEmptydirData: true,
        timeout: REBOOT_DRAIN_TIMEOUT,
      },
      secrets: secretMount(REBOOT_SECRET),
      upgrade: hostRun(REBOOT_SECRET, 'reboot.sh'),
    }),
  ];
  return docs.map((d) => yaml.dump(d, { lineWidth: -1 })).join('---\n');
}

export interface NodeRebootView {
  name: string;
  rebootRequired: boolean;
  marked: boolean;
  unschedulable: boolean;
  /** Read from the annotation set when the node was marked. */
  wasSchedulable: boolean | null;
}

export type NodeRebootStep =
  | { kind: 'mark'; node: string; wasSchedulable: boolean }
  | { kind: 'unmark'; node: string }
  | { kind: 'uncordon'; node: string };

export interface RebootRound {
  steps: NodeRebootStep[];
  /** Whether the reboot plans should exist on the cluster. */
  plans: boolean;
}

/**
 * What one pass does about reboots. Inside an open window, nodes that wait for
 * a reboot are marked and the plans run; a node that no longer waits is
 * unmarked. Outside the window, or while something else upgrades the cluster,
 * the plans are removed and a node the round left cordoned is put back, but
 * only when it was schedulable before Flui marked it.
 */
export function rebootRound(input: {
  windowOpen: boolean;
  otherUpgradeRunning: boolean;
  nodes: NodeRebootView[];
}): RebootRound {
  const active = input.windowOpen && !input.otherUpgradeRunning;
  const steps = input.nodes.flatMap((node) => nodeSteps(node, active));
  const waiting = input.nodes.some((n) => n.rebootRequired);
  return { steps, plans: active && waiting };
}

function nodeSteps(node: NodeRebootView, active: boolean): NodeRebootStep[] {
  const leftCordoned = node.unschedulable && node.wasSchedulable === true;
  if (node.marked && !node.rebootRequired) {
    const back: NodeRebootStep[] = leftCordoned
      ? [{ kind: 'uncordon', node: node.name }]
      : [];
    return [...back, { kind: 'unmark', node: node.name }];
  }
  if (active && node.rebootRequired && !node.marked) {
    return [
      { kind: 'mark', node: node.name, wasSchedulable: !node.unschedulable },
    ];
  }
  if (!active && node.marked && leftCordoned) {
    return [{ kind: 'uncordon', node: node.name }];
  }
  return [];
}
