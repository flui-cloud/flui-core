/** Where one node stands in a round of reboots. */
export type RebootNodeState = 'waiting' | 'rebooting' | 'done' | 'stopped';

export interface RebootRoundRecord {
  nodes: Record<string, RebootNodeState>;
}

export interface RoundNodeView {
  name: string;
  marked: boolean;
  schedulable: boolean;
  rebootRequired: boolean;
}

/**
 * The next state of a round from what the nodes show now: a marked node waits,
 * then reboots (cordoned); a node no longer marked and no longer waiting is
 * done; a node still marked when the window closes is stopped. A node marked
 * for the first time joins the round.
 */
export function advanceRound(
  previous: RebootRoundRecord | null,
  nodes: RoundNodeView[],
  windowOpen: boolean,
): RebootRoundRecord {
  const states: Record<string, RebootNodeState> = { ...previous?.nodes };
  for (const node of nodes) {
    const before = states[node.name];
    if ((!before && !node.marked) || before === 'done') continue;
    states[node.name] = nextState(node, windowOpen);
  }
  return { nodes: states };
}

function nextState(node: RoundNodeView, windowOpen: boolean): RebootNodeState {
  if (!node.marked) return node.rebootRequired ? 'stopped' : 'done';
  if (!windowOpen) return 'stopped';
  return node.schedulable ? 'waiting' : 'rebooting';
}

/** A round ends once no node in it is still waiting or rebooting. */
export function roundOutcome(
  round: RebootRoundRecord,
): 'running' | 'completed' | 'stopped' {
  const states = Object.values(round.nodes);
  if (states.some((s) => s === 'waiting' || s === 'rebooting'))
    return 'running';
  return states.includes('stopped') ? 'stopped' : 'completed';
}

export function roundProgress(round: RebootRoundRecord): number {
  const states = Object.values(round.nodes);
  if (states.length === 0) return 0;
  return Math.round(
    (states.filter((s) => s === 'done').length / states.length) * 100,
  );
}
