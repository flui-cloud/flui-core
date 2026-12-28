import type { OutcomeAnswer } from '../../action-cycle/commands/command-outcome.core';
import type { CommandArguments } from '../../action-cycle/commands/command.core';
import {
  FirewallCoverageStatus,
  FirewallResponseDto,
  HostFirewallLayerDto,
  HostFirewallLayerState,
} from './dto/cluster-firewall.dto';

type Attachment = { attachedNodeIds?: string[]; error?: string };

/** The rules can be accepted while some servers are still outside them. */
export function firewallEnabled(result: unknown): OutcomeAnswer {
  const answer = result as FirewallResponseDto | null;
  const nodes = answer?.clusterInfo?.nodes ?? [];
  const attachment = (
    answer?.metadata as { attachment?: Attachment } | null | undefined
  )?.attachment;
  switch (answer?.coverageStatus) {
    case FirewallCoverageStatus.FULL:
      return {
        state: 'succeeded',
        says: `The firewall is on and covers every server.${hostProblem(answer.hostLayer)}`,
      };
    case FirewallCoverageStatus.PARTIAL: {
      const outside = nodes.filter(
        (node) => !attachment?.attachedNodeIds?.includes(node.nodeId),
      );
      return {
        state: 'failed',
        reason: 'partly_done',
        says: `The rules are in place, but ${outside.length} of ${nodes.length} servers are not covered: ${outside.map((node) => node.serverName).join(', ')}.`,
      };
    }
    case FirewallCoverageStatus.ORPHANED:
      return {
        state: 'failed',
        reason: 'no_servers',
        says: 'The rules were saved, but there is no server to protect.',
      };
    default:
      return {
        state: 'uncertain',
        reason: 'not_verified',
        says: `The rules were sent, but Flui could not check which servers they cover${attachment?.error ? `: ${attachment.error}` : '.'}`,
      };
  }
}

function hostProblem(layer: HostFirewallLayerDto | undefined): string {
  return layer?.state === HostFirewallLayerState.FAILED ||
    layer?.state === HostFirewallLayerState.BLOCKED
    ? ` The second firewall, on the servers themselves, is not in place: ${layer.reason ?? 'no reason was given.'}`
    : '';
}

/** A failure on the servers is written on the firewall, and never fails the call. */
export function hostLayerSet(
  result: unknown,
  args?: CommandArguments,
): OutcomeAnswer {
  const layer = (result as FirewallResponseDto | null)?.hostLayer;
  const wanted =
    (args?.body as { enabled?: unknown } | undefined)?.enabled !== false;
  const goal = wanted
    ? HostFirewallLayerState.APPLIED
    : HostFirewallLayerState.OFF;
  if (layer?.state === goal) {
    return {
      state: 'succeeded',
      says: wanted
        ? `The firewall is on, on ${layer.appliedNodes ?? 'all'} server${layer.appliedNodes === 1 ? '' : 's'}.`
        : 'The firewall was taken off the servers.',
    };
  }
  if (!layer) {
    return {
      state: 'uncertain',
      reason: 'not_verified',
      says: 'The choice was saved, but Flui could not read what the servers do now.',
    };
  }
  const why = layer.reason ? `: ${layer.reason}` : '.';
  return {
    state: 'failed',
    reason: layer.state,
    says: wanted
      ? `The choice was saved, but the firewall is not on the servers yet${why}`
      : `The choice was saved, but the firewall is still on the servers${why}`,
  };
}
