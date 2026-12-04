import { ExposureBlock, SecurityState } from './exposure.core';

export interface NodeHygiene {
  cluster: string;
  node: string;
  /** null while the node has not reported. */
  securityUpdates: boolean | null;
  rebootRequired: boolean | null;
  /** When the node began waiting for a reboot, as it reports it. */
  rebootPendingSince: string | null;
  /** The cluster's next maintenance window; null when it has none. */
  rebootAt: string | null;
  /** A pending reboot no window will take, or one waiting longer than REBOOT_OVERDUE_DAYS. */
  rebootOverdue: boolean;
  /** The K3s the node runs, null when the cluster could not be read. */
  k3s: string | null;
  k3sBehind: boolean;
}

export interface NodesBlock {
  state: SecurityState;
  reason: string;
  /** K3s the installed Flui release installs. */
  releaseK3s: string;
  /** When the SSH certificate authority in use was created or last rotated. */
  sshCaSince: string | null;
  unreachableClusters: string[];
  items: NodeHygiene[];
}

export interface PermanentGrant {
  id: string;
  action: string;
  sentence: string;
  since: string;
  lastUsedAt: string | null;
}

export interface AccessBlock {
  state: SecurityState;
  reason: string;
  /** What your agents may do without asking, as the Agents page lists it. */
  grantedPermanently: PermanentGrant[];
  /** Whether the caller may take a grant back from this page: full access to the access section. */
  canRevoke: boolean;
  pendingRequests: number;
  temporaryGrants: number;
  /** What the sign-ins to the nodes say, on its own. */
  sshAlerts: SecurityState;
  signIns: NodeSignIns;
  /** Whether the caller may mark an address as known: the same person as for `canRevoke`. */
  canMarkKnown: boolean;
}

export interface SignInWithoutCertificate {
  cluster: string;
  node: string;
  user: string;
  address: string;
  at: string;
  /** Still within the window its alert watches. */
  open: boolean;
}

export interface NewAddress {
  id: string;
  cluster: string;
  node: string;
  user: string;
  address: string;
  firstSeenAt: string;
  lastSeenAt: string;
}

export interface RepeatedFailures {
  cluster: string;
  node: string;
  since: string;
}

/**
 * Sign-ins to the nodes worth a look: without a Flui certificate in the last
 * week, from an address nobody marked as known, and failures piling up now.
 */
export interface NodeSignIns {
  withoutCertificate: SignInWithoutCertificate[];
  newAddresses: NewAddress[];
  failedAttempts: RepeatedFailures[];
}

export const NO_SIGN_INS: NodeSignIns = {
  withoutCertificate: [],
  newAddresses: [],
  failedAttempts: [],
};

export const WITHOUT_CERTIFICATE_DAYS = 7;

export interface RuntimeBlock {
  state: SecurityState;
  reason: string;
}

/**
 * Exposure, nodes and runtime are there for whoever may see the
 * infrastructure, access for whoever may see access; a block the caller may
 * not see is absent, not refused.
 */
export interface SecurityOverview {
  state: SecurityState;
  checkedAt: string;
  release: string;
  clusters?: number;
  nodes?: number;
  exposure?: ExposureBlock;
  nodeHygiene?: NodesBlock;
  runtime?: RuntimeBlock;
  access?: AccessBlock;
}

/** What a caller may see of the page, from the sections they reach and at what level. */
export interface OverviewSight {
  infrastructure: boolean;
  access: boolean;
  /** Full access to the access section, and a person: the revoke route refuses agents. */
  canRevoke: boolean;
}

export function sightFrom(
  sections: Array<{ key: string; level: 'full' | 'read-only' }>,
  isAgent: boolean,
): OverviewSight {
  const access = sections.find((s) => s.key === 'access');
  return {
    infrastructure: sections.some((s) => s.key === 'infrastructure'),
    access: !!access,
    canRevoke: access?.level === 'full' && !isAgent,
  };
}

export const FULL_SIGHT: OverviewSight = {
  infrastructure: true,
  access: true,
  canRevoke: true,
};

export const REBOOT_OVERDUE_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

export const plural = (n: number, word: string, many = `${word}s`) =>
  `${n} ${n === 1 ? word : many}`;
export const verb = (n: number, one: string, many: string) =>
  n === 1 ? one : many;

/** `2026-12-09T22:00:00.000Z` → `2026-12-09 22:00 UTC`, the same on every surface. */
export function utcMinute(iso: string): string {
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

function k3sParts(version: string): number[] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:\+k3s(\d+))?/.exec(version);
  return m ? [m[1], m[2], m[3], m[4] ?? '0'].map(Number) : null;
}

/** True when the node runs an older K3s than the release installs; unknown is never behind. */
export function k3sBehind(running: string | null, release: string): boolean {
  if (!running) return false;
  const a = k3sParts(running);
  const b = k3sParts(release);
  if (!a || !b) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return a[i] < b[i];
  }
  return false;
}

/** A reboot a window will take is routine; one with no window, or waiting over a week, needs a person. */
export function rebootOverdue(
  n: Pick<NodeHygiene, 'rebootRequired' | 'rebootAt' | 'rebootPendingSince'>,
  now: Date,
): boolean {
  if (!n.rebootRequired) return false;
  if (!n.rebootAt) return true;
  if (!n.rebootPendingSince) return false;
  const waited = now.getTime() - Date.parse(n.rebootPendingSince);
  return waited > REBOOT_OVERDUE_DAYS * DAY_MS;
}

export function buildNodes(
  rows: Array<Omit<NodeHygiene, 'rebootOverdue'>>,
  releaseK3s: string,
  sshCaSince: string | null,
  unreachableClusters: string[],
  now: Date,
): NodesBlock {
  const items = rows.map((n) => ({
    ...n,
    rebootOverdue: rebootOverdue(n, now),
  }));
  const count = (test: (n: NodeHygiene) => boolean) =>
    items.filter(test).length;
  const off = count((n) => n.securityUpdates === false);
  const noWindow = count((n) => n.rebootOverdue && !n.rebootAt);
  const waitedLong = count((n) => n.rebootOverdue && !!n.rebootAt);
  const behind = count((n) => n.k3sBehind);
  const silent = count((n) => n.securityUpdates === null);
  const inWindow = items.filter((n) => n.rebootRequired && !n.rebootOverdue);
  const block: NodesBlock = {
    state: 'attention',
    reason: '',
    releaseK3s,
    sshCaSince,
    unreachableClusters,
    items,
  };
  if (off > 0) {
    block.reason = `${plural(off, 'node')} ${verb(off, 'does', 'do')} not install security updates`;
  } else if (noWindow > 0) {
    block.reason = `${plural(noWindow, 'node')} ${verb(noWindow, 'waits', 'wait')} for a reboot and no maintenance window is set`;
  } else if (waitedLong > 0) {
    block.reason = `${plural(waitedLong, 'node')} ${verb(waitedLong, 'has', 'have')} waited more than ${REBOOT_OVERDUE_DAYS} days for a reboot`;
  } else if (behind > 0) {
    block.reason = `${plural(behind, 'node')} ${verb(behind, 'runs', 'run')} an older K3s than ${releaseK3s}`;
  } else if (silent > 0) {
    block.reason = `${plural(silent, 'node')} ${verb(silent, 'has', 'have')} not reported ${verb(silent, 'its', 'their')} updates`;
  } else if (unreachableClusters.length > 0) {
    block.reason = `${plural(unreachableClusters.length, 'cluster')} could not be read`;
  } else if (inWindow.length > 0) {
    const first = inWindow
      .map((n) => n.rebootAt as string)
      .sort((a, b) => a.localeCompare(b))[0];
    block.state = 'ok';
    block.reason = `${plural(inWindow.length, 'node')} ${verb(inWindow.length, 'reboots', 'reboot')} in the maintenance window of ${utcMinute(first)}`;
  } else {
    block.state = 'ok';
    block.reason =
      'Every node installs security updates and runs the release K3s';
  }
  return block;
}

/** The sign-ins' own state and the line that says it, most urgent first; null when there is nothing. */
export function signInFinding(
  signIns: NodeSignIns,
): { state: SecurityState; reason: string } | null {
  const open = signIns.withoutCertificate.filter((s) => s.open).length;
  if (open > 0) {
    return {
      state: 'act',
      reason: `${plural(open, 'sign-in')} to the nodes without a Flui certificate`,
    };
  }
  const recent = signIns.withoutCertificate.length;
  if (recent > 0) {
    return {
      state: 'attention',
      reason: `${plural(recent, 'sign-in')} to the nodes without a Flui certificate in the last ${WITHOUT_CERTIFICATE_DAYS} days`,
    };
  }
  const fresh = signIns.newAddresses.length;
  if (fresh > 0) {
    return {
      state: 'attention',
      reason: `${plural(fresh, 'address', 'addresses')} nobody marked as known signed in to the nodes`,
    };
  }
  const failing = signIns.failedAttempts.length;
  if (failing > 0) {
    return {
      state: 'attention',
      reason: `Failed sign-ins keep coming on ${plural(failing, 'node')}`,
    };
  }
  return null;
}

export function buildAccess(
  grantedPermanently: PermanentGrant[],
  canRevoke: boolean,
  pendingRequests: number,
  temporaryGrants: number,
  signIns: NodeSignIns = NO_SIGN_INS,
): AccessBlock {
  const finding = signInFinding(signIns);
  const block: AccessBlock = {
    state: 'attention',
    reason: '',
    grantedPermanently,
    canRevoke,
    pendingRequests,
    temporaryGrants,
    sshAlerts: finding?.state ?? 'ok',
    signIns,
    canMarkKnown: canRevoke,
  };
  if (finding) {
    block.state = finding.state;
    block.reason = finding.reason;
  } else if (pendingRequests > 0) {
    block.reason = `${plural(pendingRequests, 'access request')} ${verb(pendingRequests, 'waits', 'wait')} for an answer`;
  } else if (grantedPermanently.length > 0) {
    block.reason = `Your agents may run ${plural(grantedPermanently.length, 'action')} without asking`;
  } else {
    block.state = 'ok';
    block.reason = 'Nothing granted permanently and no request waiting';
  }
  return block;
}

export const RUNTIME_NOT_SET_UP: RuntimeBlock = {
  state: 'not-set-up',
  reason: 'Runtime detection is not set up',
};

const WEIGHT: Record<SecurityState, number> = {
  'not-set-up': 0,
  ok: 0,
  attention: 1,
  act: 2,
};

/** The page's state: the worst of the blocks the caller sees and that are set up. */
export function overallState(states: SecurityState[]): SecurityState {
  const worst = Math.max(0, ...states.map((s) => WEIGHT[s]));
  if (worst === 2) return 'act';
  return worst === 1 ? 'attention' : 'ok';
}
