import { money } from '../../clusters/costs/provider-billing';
import {
  NO_MONEY_CEILING,
  ProvisionMode,
  ScalingIntent,
  buysOnItsOwn,
} from '../scaling.core';
import type { PurchaseHoldCause } from './purchase-hold';

/**
 * Why a decision stayed a decision.
 *
 * Named rather than described, because these are the sentences somebody reads
 * when a machine did not appear, and "it did nothing" is the answer that sends
 * them looking in the wrong place.
 *
 * There is deliberately no installation-wide spending grant here. A scaling
 * group is already the deliberate act — nothing autoscales until somebody
 * writes one — and the group carries its own ceilings, in money and in nodes,
 * where a reader can see them. A second ceiling outside the product guarded one
 * path while `POST /clusters` and `addWorkers` bought servers with none, so it
 * was not protecting the installation's wallet; it was adding friction to a
 * third of the ways out of it. What needs consent is acting *without a person*,
 * and that consent is `provision: automatic` on the group.
 */
export type ActuationRefusal =
  | 'provider-cannot-buy'
  | 'group-is-manual'
  | 'no-money-ceiling'
  | 'unpriced-purchase'
  | 'outside-the-network'
  | 'purchase-in-flight'
  | 'last-purchase-failed'
  | 'last-removal-failed'
  | 'just-added'
  | 'cluster-not-ready';

/**
 * How long a node is left alone after one has joined.
 *
 * Load that just outgrew the fleet rarely goes away within minutes, and a node
 * handed back that soon is bought again at the next spike — each purchase
 * billed as a fresh hour. The same pause the upstream cluster autoscaler takes
 * after adding a node.
 */
export const HOLD_AFTER_ADD_MINUTES = 10;

export interface ActuationFacts {
  canProvision: boolean;
  /** Of the ceiling; euros when not said. */
  currency?: string;
  provision: ProvisionMode;
  clusterReady: boolean;
  /** A machine already on its way. Nothing may be added while one is in flight. */
  purchaseInFlight: boolean;
  /**
   * The last purchase on this cluster, when it failed and nobody has asked the
   * group to try again since. Null once a later purchase went through.
   */
  failedPurchase: {
    at: Date;
    error: string | null;
    until?: Date;
    cause?: PurchaseHoldCause;
  } | null;
  /** The last removal here, when it failed and its pause is not over yet. */
  failedRemoval?: { at: Date; error: string | null; until: Date } | null;
  /** Minutes since a node last joined this cluster, or null if none ever did. */
  minutesSinceAdded: number | null;
  /** When that node joined — said as a time, so the sentence is the same on every pass. */
  lastJoinedAt?: Date | null;
  clusterRegion: string | null;
  /**
   * The regions a node bought for this cluster could join it from, or null
   * where geography fences nothing (a network Flui builds, or a global one).
   */
  reachableRegions: string[] | null;
  /**
   * The group's own ceiling in money, or null where it set none.
   *
   * Used only to decide whether an unpriced purchase may go ahead: a group that
   * named no ceiling has accepted whatever the shape costs, and one that named
   * a ceiling cannot have it honoured against an unknown amount. The ceiling
   * itself is enforced on the ladder, which knows the fleet and says it better.
   */
  monthlyCap: number | null;
  /** A person approved this one purchase, so the group's own consent is not needed. */
  approvedByPerson?: boolean;
  intent: ScalingIntent;
}

export interface ActuationVerdict {
  act: boolean;
  refusal: ActuationRefusal | null;
  /** The whole of the answer, in the words a decision row carries. */
  because: string;
}

const no = (refusal: ActuationRefusal, because: string): ActuationVerdict => ({
  act: false,
  refusal,
  because,
});

/**
 * The gate between deciding and acting.
 *
 * Not between deciding and *spending*: the money ceiling belongs to the ladder,
 * which refuses a shape the fleet cannot afford before it is ever chosen, and
 * names the nodes carrying no price while it does. What is left here is whether
 * this group may act at all, and whether now is a moment to act in.
 */
export function mayAct(facts: ActuationFacts): ActuationVerdict {
  const { intent } = facts;

  if (!facts.canProvision) {
    // A removal is refused here too, and for a different reason than a
    // purchase. Flui *can* detach a machine the operator brought — but it
    // cannot bring it back, and giving back a node that saves nobody a bill and
    // needs a person to re-attach is a trade nothing should make on its own.
    return no(
      'provider-cannot-buy',
      intent.kind === 'remove'
        ? "Flui cannot put a machine back on this provider, and these are the operator's own machines — removing one saves no bill and leaves a node only a person can re-attach. It is named instead."
        : 'Flui cannot create a server on this provider, so the decision is the whole of what happens here.',
    );
  }

  const consent = consentRefusal(facts);
  if (consent) return consent;

  if (facts.purchaseInFlight) {
    return no(
      'purchase-in-flight',
      intent.kind === 'remove'
        ? 'A machine is on its way to this cluster, so the fleet is about to be a different size. Nothing is removed until it has joined or failed — a count that is about to change is not a count to act on.'
        : 'A machine is already on its way to this cluster. Nothing else is added until it has joined or failed — an app stays stuck for the whole of a provisioning, and a loop that did not wait would add one node a minute for it.',
    );
  }

  const failed = failedPurchaseRefusal(facts) ?? failedRemovalRefusal(facts);
  if (failed) return failed;

  const held = justAddedRefusal(facts);
  if (held) return held;

  if (!facts.clusterReady) {
    return no(
      'cluster-not-ready',
      'The cluster is not in a state where a node can be attached to it.',
    );
  }

  if (intent.kind === 'remove') {
    return {
      act: true,
      refusal: null,
      because: intent.neverJoined
        ? 'It never joined, so nothing runs on it, and it is billed until it is removed.'
        : 'The fleet is above its target and the node can be emptied.',
    };
  }

  // Regions are the cluster's private network, not a preference: a machine
  // bought where that network does not reach has no way in. Where it does —
  // several regions of one network zone — the purchase goes there.
  if (
    intent.region &&
    facts.reachableRegions &&
    !facts.reachableRegions.includes(intent.region)
  ) {
    return no(
      'outside-the-network',
      `The shape that won is in ${intent.region}, which this cluster's private network does not reach (it reaches ${facts.reachableRegions.join(', ')}). A node added there could not join, so adding it is left to a person who can also arrange the network.`,
    );
  }

  if (intent.hourlyEur === null && facts.monthlyCap !== null) {
    return no(
      'unpriced-purchase',
      `The shape that won carries no published price, and this group's ceiling of ${money(facts.monthlyCap, facts.currency ?? 'EUR')} a month cannot be honoured against an unknown amount. It is named in the alarm instead.`,
    );
  }

  return {
    act: true,
    refusal: null,
    because:
      'This group adds nodes automatically, and the ladder chose within its ceilings.',
  };
}

function unitOf(currency: string): string {
  if (currency === 'EUR') return 'euros';
  return currency === 'USD' ? 'dollars' : currency;
}

function justAddedRefusal(facts: ActuationFacts): ActuationVerdict | null {
  const { intent } = facts;
  // The stand-in of a replacement was bought to take this node's place, not
  // for a load that may return: holding the old node back only pays for both.
  // A node that never joined carries no load at all, and a person who asks for
  // the removal is not a load that comes and goes.
  if (
    intent.kind === 'remove' &&
    !intent.completesReplacement &&
    !intent.neverJoined &&
    !facts.approvedByPerson &&
    facts.minutesSinceAdded !== null &&
    facts.minutesSinceAdded < HOLD_AFTER_ADD_MINUTES
  ) {
    return no(
      'just-added',
      `${joinedPhrase(facts.lastJoinedAt ?? null)} Nothing is removed within ${HOLD_AFTER_ADD_MINUTES} minutes of a node joining — the load that called for it rarely leaves that fast, and removing it only to add it again is paid for twice.`,
    );
  }
  return null;
}

/** Whether the group, or a person for it, consented to acting at all. */
function consentRefusal(facts: ActuationFacts): ActuationVerdict | null {
  const { intent } = facts;
  if (facts.provision !== 'automatic') {
    return no(
      'group-is-manual',
      intent.kind === 'remove'
        ? 'This group is manual: it names the node it would remove and removes nothing on its own. A person can approve this removal, or set the group to act automatically.'
        : 'This group is manual: it names the machine and adds nothing on its own. A person can approve adding this one node, or set the group to add nodes automatically.',
    );
  }

  if (
    !facts.approvedByPerson &&
    !buysOnItsOwn({
      provision: facts.provision,
      maxMonthlyCost: facts.monthlyCap,
    })
  ) {
    return no(
      'no-money-ceiling',
      intent.kind === 'remove'
        ? `This group is set to automatic but names no monthly ceiling in ${unitOf(facts.currency ?? 'EUR')}, so it acts on nothing on its own — it removes nothing either. Set a monthly ceiling to let it act.`
        : NO_MONEY_CEILING,
    );
  }
  return null;
}

function failedPurchaseRefusal(facts: ActuationFacts): ActuationVerdict | null {
  const { intent } = facts;
  // A purchase that failed is no longer in flight, so without this the next
  // pass buys again — once a minute, for as long as the cause lasts. Where the
  // failure comes after the server exists, every retry leaves one behind.
  if (intent.kind !== 'remove' && facts.failedPurchase) {
    const { at, error, until, cause: heldBy } = facts.failedPurchase;
    const when = `at ${clock(at)}`;
    if (until && heldBy === 'did-not-join') {
      return no(
        'last-purchase-failed',
        `The machine Flui ordered ${when} never joined the cluster, and it is given back. Flui tries another one from ${clock(until)}, without anyone asking.`,
      );
    }
    if (until) {
      return no(
        'last-purchase-failed',
        `The provider had none of that machine left when Flui ordered it ${when}; nothing was created. Flui reads availability again and decides from ${clock(until)}, without anyone asking.`,
      );
    }
    const cause = error ? `: ${withoutTrailingStops(error)}.` : '.';
    return no(
      'last-purchase-failed',
      `The last machine Flui tried to add here failed ${when}${cause} Nothing more is added until that is looked at — a failing addition retried every minute can leave a server behind each time. Once the cause is fixed, ask this group to try again.`,
    );
  }
  return null;
}

/**
 * A removal that failed is still what the fleet calls for, so without a pause
 * the next pass orders it again, once a minute, for as long as the cause lasts.
 */
function failedRemovalRefusal(facts: ActuationFacts): ActuationVerdict | null {
  if (facts.intent.kind !== 'remove' || !facts.failedRemoval) return null;
  const { at, error, until } = facts.failedRemoval;
  const cause = error ? `: ${withoutTrailingStops(error)}.` : '.';
  return no(
    'last-removal-failed',
    `Flui tried to remove a node at ${clock(at)} and could not${cause} The node is still there and still billed. Flui tries again at ${clock(until)}.`,
  );
}

/**
 * A time rather than an age: a decision repeated on every pass is recognised
 * as the same one only while its sentence does not change, and "3 minutes ago"
 * changes every minute.
 */
function clock(at: Date): string {
  return `${at.toISOString().slice(11, 16)} UTC`;
}

function joinedPhrase(at: Date | null): string {
  if (!at) return 'A node joined moments ago.';
  const until = new Date(at.getTime() + HOLD_AFTER_ADD_MINUTES * 60_000);
  return `A node joined at ${clock(at)}; nothing is removed before ${clock(until)}.`;
}

function withoutTrailingStops(text: string): string {
  let end = text.length;
  while (end > 0 && (text[end - 1] === '.' || /\s/.test(text[end - 1]))) end--;
  return text.slice(0, end);
}
