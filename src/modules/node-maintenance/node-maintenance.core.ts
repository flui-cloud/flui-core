import * as yaml from 'js-yaml';
import {
  ALL_TAINTS,
  HostPlanDoc,
  hostPlan,
  hostPlanSecret,
  hostRun,
  hostSecretMount,
} from '../../common/k8s/host-plan.util';
import {
  BaselineOptions,
  DEFAULT_BASELINE,
  baselineVersion,
  nodeBaselineScript,
  rebootScript,
  rebootVersion,
  scriptDigest,
} from './node-maintenance.scripts';
import {
  MEMORY_PROTECTION_LABEL,
  memoryProtectionScript,
} from './memory-protection.core';

export const BASELINE_PLAN = 'flui-node-baseline';
export const BASELINE_SECRET = 'flui-node-baseline';
export const REBOOT_SERVER_PLAN = 'flui-node-reboot-server';
export const REBOOT_AGENT_PLAN = 'flui-node-reboot-agent';
export const REBOOT_SECRET = 'flui-node-reboot';
export const REBOOT_LABEL = 'flui.cloud/reboot-required';
export const WAS_SCHEDULABLE_ANNOTATION = 'flui.cloud/reboot-was-schedulable';
export const REBOOT_DRAIN_TIMEOUT = '15m';
export const MEMORY_PROTECTION_PLAN = 'flui-memory-protection';
export const MEMORY_PROTECTION_SECRET = 'flui-memory-protection';

const CONTROL_PLANE = 'node-role.kubernetes.io/control-plane';

const MAINTENANCE = { 'flui.cloud/node-maintenance': 'true' };

export function baselineManifest(
  now: Date,
  options: BaselineOptions = DEFAULT_BASELINE,
): string {
  const script = nodeBaselineScript(options);
  const docs: HostPlanDoc[] = [
    hostPlanSecret(BASELINE_SECRET, { 'baseline.sh': script }),
    hostPlan(BASELINE_PLAN, MAINTENANCE, {
      concurrency: 1,
      version: baselineVersion(script, now, options.chosenAt),
      nodeSelector: {
        matchExpressions: [
          { key: 'kubernetes.io/os', operator: 'In', values: ['linux'] },
        ],
      },
      tolerations: ALL_TAINTS,
      secrets: hostSecretMount(BASELINE_SECRET),
      upgrade: hostRun(BASELINE_SECRET, 'baseline.sh'),
    }),
  ];
  return docs.map((d) => yaml.dump(d, { lineWidth: -1 })).join('---\n');
}

/** Runs on the nodes Flui has found room on, and again only when the script changes. */
export function memoryProtectionManifest(): string {
  const script = memoryProtectionScript();
  const docs: HostPlanDoc[] = [
    hostPlanSecret(MEMORY_PROTECTION_SECRET, { 'memory.sh': script }),
    hostPlan(MEMORY_PROTECTION_PLAN, MAINTENANCE, {
      concurrency: 1,
      version: scriptDigest(script),
      nodeSelector: {
        matchExpressions: [
          { key: MEMORY_PROTECTION_LABEL, operator: 'In', values: ['on'] },
        ],
      },
      tolerations: ALL_TAINTS,
      secrets: hostSecretMount(MEMORY_PROTECTION_SECRET),
      upgrade: hostRun(MEMORY_PROTECTION_SECRET, 'memory.sh'),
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
  const docs: HostPlanDoc[] = [
    hostPlanSecret(REBOOT_SECRET, { 'reboot.sh': rebootScript() }),
    hostPlan(REBOOT_SERVER_PLAN, MAINTENANCE, {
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
      secrets: hostSecretMount(REBOOT_SECRET),
      upgrade: hostRun(REBOOT_SECRET, 'reboot.sh'),
    }),
    hostPlan(REBOOT_AGENT_PLAN, MAINTENANCE, {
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
      secrets: hostSecretMount(REBOOT_SECRET),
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

export interface NodeMetadataLike {
  metadata?: {
    name?: string;
    labels?: Record<string, string>;
    annotations?: Record<string, string>;
  };
  spec?: { unschedulable?: boolean };
}

export function nodeRebootView(
  node: NodeMetadataLike,
  waiting: Set<string>,
): NodeRebootView {
  const name = node.metadata?.name ?? '';
  const was = node.metadata?.annotations?.[WAS_SCHEDULABLE_ANNOTATION];
  return {
    name,
    rebootRequired: waiting.has(name),
    marked: node.metadata?.labels?.[REBOOT_LABEL] === 'true',
    unschedulable: node.spec?.unschedulable === true,
    wasSchedulable: was === undefined ? null : was === 'true',
  };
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
