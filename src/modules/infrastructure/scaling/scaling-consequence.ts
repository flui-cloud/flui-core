import { currencyOf, money } from '../clusters/costs/provider-billing';
import { buysOnItsOwn } from './scaling.core';

/**
 * What a scaling group authorises, said in one line of prose.
 *
 * Two readers, one derivation. The route's `@ActionCycle` clause reads the
 * unvalidated body a person is being asked to approve; the MCP tool reads the
 * group the API answered with, where the defaults are already applied and the
 * provider's capability travels beside it. Writing the sentence twice would be
 * writing two answers to "what did I just agree to".
 *
 * Nothing here reads a table or calls anything: a clause is fed a raw body
 * before the pipes have run, and a clause that fails for a reason unrelated to
 * the decision is worse than a shorter sentence.
 */

const PROVISION_TAIL: Record<string, string> = {
  automatic: 'without asking you',
  manual: 'asking a person before each node is added',
};

export interface ScalingAuthority {
  /** The ceiling urgency may reach. Null when the request does not restate it. */
  max: number | null;
  /**
   * `null` is no ceiling at all and `undefined` is "not stated in this
   * request" — two different sentences, and neither of them is zero.
   */
  monthlyCapEur: number | null | undefined;
  /** Of the ceiling; euros when not said. */
  currency?: string;
  provision: 'automatic' | 'manual' | undefined;
}

/** Set by the server on the body a sentence is written from, never by the caller. */
export const CLUSTER_CURRENCY = Symbol('clusterCurrency');

function moneyPhrase(
  cap: number | null | undefined,
  currency = 'EUR',
): string | null {
  if (cap === undefined) return null;
  return cap === null
    ? 'with no spending ceiling'
    : `never past a spending ceiling of ${money(cap, currency)} a month`;
}

/** The bare authority, with no provider in the picture. */
export function scalingAuthoritySentence(
  authority: ScalingAuthority,
): string | undefined {
  const parts: string[] = [];
  if (authority.max !== null) parts.push(`up to ${authority.max} nodes`);
  const ceiling = moneyPhrase(authority.monthlyCapEur, authority.currency);
  if (ceiling) parts.push(ceiling);
  if (!parts.length) return undefined;
  const tail = authority.provision
    ? PROVISION_TAIL[authority.provision]
    : undefined;
  if (tail) parts.push(tail);
  return parts.join(', ');
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * The clause a person reads under the request, derived from the body they are
 * being asked to approve.
 *
 * A `limits` block that is present without a cap is a cap being *removed*, so
 * it has to speak; a `limits` block that is absent leaves the cap alone and
 * must stay silent, or the sentence would announce a change nobody made.
 */
export function scalingConsequenceClause(body: unknown): string | undefined {
  if (!body || typeof body !== 'object') return undefined;
  const b = body as {
    bounds?: { max?: unknown } | null;
    limits?: { maxMonthlyCost?: unknown } | null;
    provision?: unknown;
    [CLUSTER_CURRENCY]?: string;
  };
  const provision =
    b.provision === 'automatic' || b.provision === 'manual'
      ? b.provision
      : undefined;
  return scalingAuthoritySentence({
    max: finiteNumber(b.bounds?.max),
    monthlyCapEur: b.limits ? finiteNumber(b.limits.maxMonthlyCost) : undefined,
    currency: b[CLUSTER_CURRENCY],
    provision,
  });
}

export interface ScalingGroupAuthorityFacts {
  bounds: { max: number };
  limits: { maxMonthlyCost: number | null };
  provision: 'automatic' | 'manual';
  capability: { canProvision: boolean; hasCatalogue: boolean };
  currency?: string;
}

/**
 * The same sentence for a group that already exists, where the provider's
 * declarations are known.
 *
 * The asymmetry lives here rather than in prose about it: where nothing can be
 * provisioned the ceiling is not a budget, it is the figure an alarm quotes —
 * and where there is no catalogue there is no figure at all, only what a
 * machine has to hold.
 */
export function scalingConsequenceOf(
  group: ScalingGroupAuthorityFacts,
): string {
  const nodes = `up to ${group.bounds.max} nodes`;

  if (!group.capability.hasCatalogue) {
    return `${nodes}, and Flui adds none of them: with no catalogue there is no shape and no price to name, so this group can only say what a machine has to hold and raise an alarm for a person`;
  }

  const ceiling = moneyPhrase(group.limits.maxMonthlyCost, group.currency);

  if (!group.capability.canProvision) {
    return `${nodes}, ${ceiling} — and Flui adds none of them here: it names a shape and its price in an alarm, and a person adds it`;
  }

  return `${nodes}, ${ceiling}, ${PROVISION_TAIL[group.provision]}`;
}

/**
 * What a person is agreeing to when they let this be written.
 *
 * It has to hold in both worlds, because it cannot see which one it is in: an
 * action cycle's consequence is a fixed sentence, and whether this group buys
 * depends on a field in the very body being written.
 */
export const SCALING_CONSEQUENCE =
  'This becomes the standing limit the cluster is sized against, in nodes. ' +
  'A group set to add nodes automatically acts on it without asking again, up to ' +
  'its maximum of nodes, and the engine never lets the fleet pass the ' +
  'spending ceiling underneath; one set to decide writes down what it would ' +
  'have added and stops. Where the provider has no create API at all, this ' +
  'is simply the figure an alarm quotes to a person.';

export const RETRY_PURCHASE_CONSEQUENCE =
  'The group may add nodes again from its next pass, inside the same node limits ' +
  'and spending ceiling. If the cause of the failure is still there, the next ' +
  'node fails the same way and the group holds back again.';

export type ScalingModeKind = 'automatic' | 'manual' | 'alarm-only';

export interface ScalingModeLabel {
  mode: ScalingModeKind;
  label: string;
  attention: boolean;
}

export interface ScalingModeFacts {
  provider: string;
  canProvision: boolean;
  provision: 'automatic' | 'manual';
  maxMonthlyCost: number | null;
  maxNodes: number;
}

function alarmOnlyLabel(provider: string): string {
  return provider === 'byos'
    ? 'Alarm only — Flui cannot add nodes to your own servers'
    : `Alarm only — Flui cannot add nodes on ${provider}`;
}

/** The one name of the group's mode, the same word as its setting, said the same on every surface. */
export function scalingModeLabel(facts: ScalingModeFacts): ScalingModeLabel {
  if (!facts.canProvision) {
    return {
      mode: 'alarm-only',
      label: alarmOnlyLabel(facts.provider),
      attention: false,
    };
  }
  if (facts.provision !== 'automatic') {
    return {
      mode: 'manual',
      label: 'Manual — Flui does not add nodes',
      attention: true,
    };
  }
  if (!buysOnItsOwn(facts)) {
    return {
      mode: 'automatic',
      label: 'Automatic without a spending ceiling — Flui does not add nodes',
      attention: true,
    };
  }
  const nodes = `${facts.maxNodes} ${facts.maxNodes === 1 ? 'node' : 'nodes'}`;
  return {
    mode: 'automatic',
    label: `Automatic — adds up to ${nodes} (spending ceiling ${money(facts.maxMonthlyCost, currencyOf(facts.provider))}/mo)`,
    attention: false,
  };
}

/** A cluster with no group has nothing that buys, whatever its provider allows. */
export function noGroupLabel({
  provider,
  canProvision,
}: Pick<ScalingModeFacts, 'provider' | 'canProvision'>): ScalingModeLabel {
  return canProvision
    ? {
        mode: 'manual',
        label: 'No group — Flui does not add nodes',
        attention: true,
      }
    : {
        mode: 'alarm-only',
        label: alarmOnlyLabel(provider),
        attention: false,
      };
}

export const APPROVE_PURCHASE_CONSEQUENCE =
  'One node is added now, the one the group proposes, inside its node ' +
  'limits and spending ceiling, and billed from the moment it is created. The group ' +
  'stays manual: nothing else is added on its own. If the proposal changed ' +
  'since it was read, nothing is added.';

/** Says the number asked for, which is the whole of this request. */
export function floorClause(body: unknown): string | undefined {
  const min = (body as { min?: unknown } | undefined)?.min;
  return typeof min === 'number' && Number.isInteger(min)
    ? `to ${min}`
    : undefined;
}

/** Names the machine in the request, so what is approved is what was read. */
export function purchaseClause(body: unknown): string | undefined {
  const { shape, region } = (body ?? {}) as Record<string, unknown>;
  return typeof shape === 'string' && typeof region === 'string'
    ? `a ${shape} in ${region}`
    : undefined;
}

export const APPROVE_REMOVAL_CONSEQUENCE =
  'One node is drained and removed now, the one the group names, and ' +
  'billing for it stops once it is deleted. Its work moves to the nodes that ' +
  'stay. The group stays manual: nothing else is removed on its own. If the ' +
  'group names another node since it was read, nothing is removed.';

export const FLOOR_CONSEQUENCE =
  'The group holds at least this many nodes, master included. Raised above ' +
  'the nodes there are: a manual group proposes the node and adds it only ' +
  'once a person approves; an automatic one adds it within its maximum and ' +
  'its spending ceiling. ' +
  'Lowered: the target moves with the floor and the group removes what is ' +
  'above it — a manual group asks a person first.';
