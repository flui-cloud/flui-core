import { createHash } from 'node:crypto';
import { routeMatches } from '../sandbox/constants/sandbox-fence-core';
import { type ToldOfRequest, readTold, saidBy } from './action-risks.core';
import type { ShownParameter } from './commands/command.core';

/**
 * The vocabulary the action cycle is written in — propose, price, approve,
 * execute, attribute, stop — with no dependency on Nest, on a repository or on
 * a request object, so every rule below can be asked a question in a test
 * without standing an application up.
 *
 * Two properties of this file carry most of the design:
 *
 *  - **a concession names a route shape and a resource, never a permission.**
 *    IAM is the ceiling of the person; a concession only removes a *pause* on
 *    something the ceiling already lets through. Writing concessions in the
 *    permission vocabulary would have made "always allow" able to widen the
 *    ceiling it hangs from, which is the one thing it must never do;
 *  - **a request body is never readable here.** It is hashed, to recognise the
 *    same call, and sealed with the platform key so that Flui can carry the
 *    call out after a yes; the sealed copy is erased once the command is over.
 *    `catalog_install` takes `userInputs`, and that is where an administrator
 *    password lands: a person deciding sees only that a value could be secret.
 */

/** Route parameters nailed down by a concession, e.g. `{ id: '<uuid>' }`. */
export type ActionBinding = Record<string, string>;

export const PROPOSAL_STATUS = {
  PENDING: 'PENDING',
  APPROVED: 'APPROVED',
  CONSUMED: 'CONSUMED',
  DENIED: 'DENIED',
  /** Raised by a release that kept nothing to run it with. */
  EXPIRED: 'EXPIRED',
} as const;

export type ProposalStatus =
  (typeof PROPOSAL_STATUS)[keyof typeof PROPOSAL_STATUS];

/** What a person may answer. `always` also writes a concession. */
export const PROPOSAL_DECISION = {
  ONCE: 'once',
  ALWAYS: 'always',
  DENY: 'deny',
} as const;

export type ProposalDecision =
  (typeof PROPOSAL_DECISION)[keyof typeof PROPOSAL_DECISION];

/**
 * How long a raised proposal stays answerable.
 *
 * It is the estimate's validity window rather than an anti-clutter setting:
 * a proposal carries what the action is expected to cost, and a price agreed on
 * Tuesday for a quote taken on Monday is a lie told by a database. An expired
 * proposal is not decidable; the agent's next attempt regenerates it with a
 * fresh window and a fresh price, which is the only reconciliation this design
 * claims to do (a provider moving its prices inside the window is accepted
 * drift, stated rather than hidden).
 */
export const PROPOSAL_TTL_MS = 60 * 60 * 1000;

/**
 * Actions a person answers every time, never "always".
 *
 * Each one removes something that cannot be brought back, or widens what a
 * credential may do. A standing permission would turn the next one into a call
 * nobody looked at, so none is offered, and one granted before an action
 * joined this list no longer applies.
 */
export const ALWAYS_ASK_ACTIONS: ReadonlySet<string> = new Set([
  'DELETE /applications/:id',
  'DELETE /applications/:id/install',
  'DELETE /catalog/installs/:id',
  'DELETE /applications/:id/schedules/:name',
  'DELETE /applications/:id/messaging/queues/:name',
  'DELETE /applications/:id/gateway/routes/:endpointId',
  'POST /infrastructure/clusters/:id/nodes/:nodeId/recover-access',
  'POST /infrastructure/clusters/:clusterId/ssh-access/keys',
  'PUT /infrastructure/clusters/:clusterId/ssh-access/password-login',
  'DELETE /infrastructure/clusters/:id/workers/:nodeId',
  'DELETE /app-migrations/:id',
  'DELETE /db-migrations/:id',
  'DELETE /full-migrations/:id',
  'POST /app-migrations/:id/destroy-source',
  'POST /full-migrations/:id/destroy-source',
  'POST /infrastructure/scaling-groups/:id/approve-removal',
  'POST /projects/:projectId/stack-instances/:instanceId/abandon',
  'DELETE /projects/:projectId/stacks/:stackId/cloning',
  'PUT /projects/:projectId/stacks/:stackId/previews/forks',
  'POST /projects/:projectId/stacks/:stackId/instances/from-production',
  'POST /projects/:projectId/stack-instances/:instanceId/recreate-from-production',
  'POST /projects/:projectId/stacks/:stackId/clone/from-production',
  'POST /projects/:projectId/stacks/:stackId/cloning/retry-from-production',
  // Each yes is to one version, or to the amounts shown: never to the next ones.
  'POST /applications/:id/rollback',
  'PATCH /applications/:appId/resources',
  'POST /applications/:appId/resources/proposal/apply',
  'POST /applications/:id/crash-diagnoses/:diagnosisId/apply',
  'PATCH /auth/api-keys/:id/scopes',
  'PATCH /auth/api-keys/:id/applications',
  'PATCH /auth/api-keys/:id/projects',
  'PATCH /auth/api-keys/:id/temporary-instances',
]);

export function asksEveryTime(action: string): boolean {
  return ALWAYS_ASK_ACTIONS.has(action) || DESTRUCTIVE_ACTIONS.has(action);
}

/** Actions that remove data, a server or an application: allowing one takes typing its name. */
export const DESTRUCTIVE_ACTIONS: ReadonlySet<string> = new Set([
  'DELETE /applications/:id',
  'DELETE /applications/:id/install',
  'DELETE /applications/:id/volume-backups/:backupId',
  'DELETE /applications/:id/messaging/queues/:name',
  'DELETE /applications/:id/schedules/:name',
  'DELETE /catalog/installs/:id',
  'DELETE /infrastructure/clusters/:id/workers/:nodeId',
  'DELETE /app-migrations/:id',
  'DELETE /db-migrations/:id',
  'DELETE /full-migrations/:id',
  'POST /app-migrations/:id/destroy-source',
  'POST /full-migrations/:id/destroy-source',
  'POST /applications/:id/volume-backups/:backupId/restore',
  'POST /applications/:id/volume-backups/:backupId/restore-files',
  'POST /infrastructure/scaling-groups/:id/approve-removal',
]);

/** The name a person types: the part being removed where the route names one, the resource otherwise. */
export function nameToType(
  action: string,
  params: Record<string, string>,
  targetName: string | undefined,
): string | undefined {
  if (!DESTRUCTIVE_ACTIONS.has(action)) return undefined;
  if (action.endsWith('/:name')) return params.name;
  // Unreadable is not a reason to stop asking: the id is typed instead.
  return targetName ?? Object.values(params).at(-1);
}

/** Whether what this body asks for is answered every time, whatever its action. */
export function bodyAsksEveryTime(
  decl: { everyTime?: { asks: (body: unknown) => boolean } },
  body: unknown,
): boolean {
  if (!decl.everyTime) return false;
  try {
    return decl.everyTime.asks(body);
  } catch {
    return true;
  }
}

/**
 * The table holding the thing a route's `:id` names, where a person would
 * rather read its name than its id. Routes that name nothing else are absent.
 */
const SUBJECT_TABLES: readonly [RegExp, string][] = [
  [/^[A-Z]+ \/applications\/:(id|appId)(\/|$)/, 'applications'],
  [/^[A-Z]+ \/auth\/api-keys\/:id(\/|$)/, 'api_keys'],
  [/^[A-Z]+ \/projects\/:id(\/|$)/, 'projects'],
  [/^[A-Z]+ \/infrastructure\/clusters\/:id(\/|$)/, 'infrastructure_clusters'],
  [
    /^[A-Z]+ \/infrastructure\/scaling-groups\/:id(\/|$)/,
    'infrastructure_scaling_groups',
  ],
];

/** Path parameters that always hold the id of the same thing, on every route. */
export const SUBJECT_TABLE_OF_PARAM: Readonly<Record<string, string>> = {
  projectId: 'projects',
  stackId: 'stacks',
};

export function subjectTableOf(action: string): string | undefined {
  return SUBJECT_TABLES.find(([route]) => route.test(action))?.[1];
}

/** Raised when an agent's call has no standing permission to proceed. */
export const ACTION_PROPOSAL_CODE = 'ACTION_PROPOSAL_PENDING';

/** Raised when the person answered "no" and the agent tried the same call again. */
export const ACTION_PROPOSAL_DENIED_CODE = 'ACTION_PROPOSAL_DENIED';

/**
 * What an agent is told when the person's no to this exact call already stands.
 *
 * It lives here, in the cycle's own vocabulary, because **two** surfaces have to
 * say it and neither may say it differently. The chat had it and the MCP
 * surface did not: a denial arrives as a plain 403, so
 * `McpApiError.agentMessage` fell through to "Refused by Flui access control …
 * access to it has to be granted first" — which sends a coding agent off to ask
 * for an IAM grant on behalf of somebody who has just decided against the
 * thing. The comment on `isStandingRefusal` had already named the trap ("both
 * surfaces present a settled decision as an access-control failure") while
 * closing it on one of them.
 *
 * `didNotTakeEffect` has to read **true** of this string — the assistant's loop
 * rebuilds what happened from the transcript, and a settled refusal is a call
 * that never ran — while the instruction to the model is the opposite of the
 * one a wait carries: not "retry once they answer" but "they answered; stop".
 */
export const AGENT_STANDING_REFUSAL_PREFIX = 'REFUSED, and the answer stands';

export function standingRefusalMessage(detail: string): string {
  return (
    `${AGENT_STANDING_REFUSAL_PREFIX}: ${detail} NOTHING was changed and nothing ` +
    `failed. Do NOT retry it and do NOT reword the arguments to get around it — a ` +
    `different wording raises a new question instead of changing this answer. Tell ` +
    `the user what was refused and offer a different course of action.`
  );
}

/** Routes are declared and matched without the global API prefix. */
export function stripApiPrefix(path: string): string {
  return path.replace(/^\/api\/v\d+/, '');
}

/** `POST /applications/:id/deploy` from its two halves. */
export function actionShape(method: string, pattern: string): string {
  return `${method.toUpperCase()} ${pattern}`;
}

/** The verb and the pattern back out of a shape. */
export function splitShape(shape: string): {
  verb: string;
  pattern: string;
} {
  const at = shape.indexOf(' ');
  if (at < 0) return { verb: '', pattern: shape };
  return { verb: shape.slice(0, at), pattern: shape.slice(at + 1) };
}

/**
 * The route parameters a declaration says define this action's edge.
 *
 * Returns `undefined` — never a partial object — when the declaration names a
 * parameter the request does not carry. That is the mechanical form of the
 * mockup's rule: *a request that cannot state its own edge does not offer
 * "always"*. It is the same fail-closed shape `sandbox-tool-visibility.ts`
 * uses for a tool that declares no routes, and for the same reason: a bound
 * resource that is half-known is a wider grant than anybody agreed to.
 */
export function bindingOf(
  bind: readonly string[] | undefined,
  params: Record<string, unknown> | undefined,
): ActionBinding | undefined {
  if (!bind?.length) return undefined;
  const binding: ActionBinding = {};
  for (const key of bind) {
    const value = params?.[key];
    if (typeof value !== 'string' || !value) return undefined;
    binding[key] = value;
  }
  return binding;
}

function compareKeys(a: string, b: string): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

/** Stable JSON: key order must not change a digest. */
function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object')
    return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => compareKeys(a, b));
  const body = entries
    .map(([k, v]) => JSON.stringify(k) + ':' + canonical(v))
    .join(',');
  return `{${body}}`;
}

/**
 * The identity of one *attempt*: shape, bound resource and arguments together.
 *
 * It is what stops an agent's retry loop from filling a person's inbox with
 * three copies of the same question — the proposal is upserted on this digest,
 * so the second attempt finds the first one and gets the same id back.
 *
 * It is a hash and never a record: what Flui needs to carry the call out is
 * kept apart, sealed.
 */
export function argsDigest(
  shape: string,
  binding: ActionBinding | undefined,
  body: unknown,
  query?: Record<string, unknown>,
): string {
  const asked = query && Object.keys(query).length ? { query } : {};
  return createHash('sha256')
    .update(
      canonical({
        shape,
        binding: binding ?? null,
        body: body ?? null,
        ...asked,
      }),
    )
    .digest('hex');
}

/** A call that states no value for something the permission limits is outside it. */
export function withinLimits(
  allowed: Record<string, number> | null | undefined,
  asked: Record<string, number> | undefined,
): boolean {
  return Object.entries(allowed ?? {}).every(
    ([name, most]) => typeof asked?.[name] === 'number' && asked[name] <= most,
  );
}

/** A concession, as far as matching is concerned. */
export interface ConcessionLike {
  action: string;
  binding?: ActionBinding | null;
  keyId?: string | null;
  revokedAt?: Date | null;
  expiresAt?: Date | null;
  limits?: Record<string, number> | null;
}

/**
 * Does this standing concession cover the call being made?
 *
 * Three conditions, each of which has to hold:
 *
 *  - it has not been revoked. The transport is stateless and this is read on
 *    every request, which is what makes a revoke stop future departures
 *    immediately and for free;
 *  - the concrete path matches the concession's route pattern, using
 *    `routeMatches` — the fence's own matcher, not a second one written here.
 *    Patterns only ever enter this table from a decorated route, so the `**`
 *    form the matcher also understands is not reachable by anybody;
 *  - every parameter the concession nailed down still has the same value.
 *    "Add nodes to control-cluster" is the pattern *plus* `{id: <that uuid>}`,
 *    and against another cluster's id it does not match — which is the whole
 *    difference between opening a door and opening a floor.
 *
 * The credential is compared too, and by id: a concession is given to *an
 * agent*, so a different key — even one the same person minted — starts from
 * proposals again.
 */
export function concessionCovers(
  concession: ConcessionLike,
  call: {
    method: string;
    path: string;
    binding?: ActionBinding;
    keyId?: string;
    limits?: Record<string, number>;
  },
  now = new Date(),
): boolean {
  if (concession.revokedAt) return false;
  if (concession.expiresAt && concession.expiresAt <= now) return false;
  if (!withinLimits(concession.limits, call.limits)) return false;
  if (!concession.keyId || concession.keyId !== call.keyId) return false;
  const { verb, pattern } = splitShape(concession.action);
  if (verb !== call.method.toUpperCase()) return false;
  if (!routeMatches(pattern, call.path)) return false;
  for (const [key, value] of Object.entries(concession.binding ?? {})) {
    if (call.binding?.[key] !== value) return false;
  }
  return true;
}

/**
 * The sentence a person reads before answering, rendered from the declaration.
 *
 * The template names its parameters as `{id}` and they are filled from the
 * binding. It is stored on the proposal and copied verbatim onto the
 * concession, so the register later shows *what was agreed to* rather than a
 * reconstruction of it from a route pattern — which is the difference between
 * an informed revoke and a change of mind.
 *
 * Identifiers, not names: resolving `<uuid>` to "control-cluster" needs a
 * domain read, and a guard that reads the domain to phrase a question is a
 * guard that can fail for reasons that have nothing to do with the decision.
 * Whoever renders the request holds the id and can resolve the name.
 */
export function renderSentence(
  template: string,
  binding: ActionBinding | undefined,
): string {
  return template.replace(/\{(\w+)\}/g, (whole, key: string) =>
    binding?.[key] ? binding[key] : whole,
  );
}

/**
 * A second clause of the sentence, worked out from the request body.
 *
 * `renderSentence` fills from route parameters, and a route parameter is the
 * only thing some actions are about. Others carry what they do in the body:
 * `POST /operating-context` has no parameters at all, and the level a note is
 * written at — the difference between "one cluster reads this" and "every
 * tenant and every guest of the demonstration reads this" — arrives there. A
 * person answering that request was being shown the verb and not the blast
 * radius.
 *
 * The contract on whatever is passed here is narrow and it is the reason this
 * is a function on the declaration rather than a domain lookup in the guard:
 *
 *  - it is **pure**. It reads no table and calls nothing. A guard that resolves
 *    a name to phrase a question is a guard that fails for reasons that have
 *    nothing to do with the decision — the same reason {@link renderSentence}
 *    fills in identifiers and never names;
 *  - it is fed an **unvalidated** body. Guards run before pipes, so the object
 *    is whatever was posted; a clause that cannot tell what it is looking at
 *    returns `undefined` and the sentence stays as it was;
 *  - it is read **once**, here, while the body is still in hand. The body is
 *    hashed and thrown away, so there is no later moment at which this could be
 *    recomputed — which is exactly the property wanted: the clause is fixed
 *    into the stored sentence before anybody reads it, and the concession
 *    copies that sentence verbatim. What was agreed to cannot be re-derived
 *    afterwards by a rule that has since changed its mind.
 *
 * A clause that throws is treated as a clause that had nothing to say. Losing
 * half a sentence is a worse answer than the whole one; refusing the call
 * because the prose failed would be a worse answer than either.
 */
export type SentenceClause = (body: unknown) => string | undefined;

export function composeSentence(
  template: string,
  binding: ActionBinding | undefined,
  clause: SentenceClause | undefined,
  body: unknown,
): string {
  const base = renderSentence(template, binding);
  const extra = saidBy(clause, body);
  return extra ? `${base} — ${extra}` : base;
}

/** Fill `:param` placeholders of a route pattern from the request's params. */
export function renderRoute(
  pattern: string,
  params: Record<string, unknown> | undefined,
): string | undefined {
  const out: string[] = [];
  for (const segment of pattern.split('/')) {
    if (!segment.startsWith(':')) {
      out.push(segment);
      continue;
    }
    const value = params?.[segment.slice(1)];
    if (typeof value !== 'string' || !value) return undefined;
    out.push(encodeURIComponent(value));
  }
  return out.join('/');
}

/**
 * Where a person goes to answer. One constant, because two places need to
 * agree on it and they are built in different rounds: the refusal that names it
 * and the panel that eventually serves it.
 */
export const PROPOSAL_DECISION_PATH = '/agents/requests';

const DEFAULT_DASHBOARD_URL = 'http://localhost:4200';

/** The dashboard's public base URL, read the way every other link is. */
export function dashboardBaseUrl(
  read: (key: string) => string | undefined,
): string {
  return read('FRONTEND_URL') ?? read('DASHBOARD_URL') ?? DEFAULT_DASHBOARD_URL;
}

function withoutTrailingSlash(url: string): string {
  let base = url;
  while (base.endsWith('/')) base = base.slice(0, -1);
  return base;
}

/** The absolute address of the page where a person answers one request. */
export function proposalDecisionUrl(
  dashboardUrl: string | undefined,
  proposalId: string,
): string {
  const base = withoutTrailingSlash(dashboardUrl || DEFAULT_DASHBOARD_URL);
  return `${base}${PROPOSAL_DECISION_PATH}/${encodeURIComponent(proposalId)}`;
}

/**
 * The page a refusal points at, always absolute: the API's own `decideUrl`
 * when it already is, joined to the dashboard otherwise. A relative path
 * relayed by an agent is a link nobody can open.
 */
export function absoluteDecisionUrl(
  proposal: Pick<ProposalRefusal, 'proposalId' | 'decideUrl'>,
  dashboardUrl: string | undefined,
): string {
  const stated = proposal.decideUrl?.trim();
  if (stated && /^https?:\/\//i.test(stated)) return stated;
  if (stated?.startsWith('/') && !stated.startsWith('//')) {
    const base = withoutTrailingSlash(dashboardUrl || DEFAULT_DASHBOARD_URL);
    return `${base}${stated}`;
  }
  return proposalDecisionUrl(dashboardUrl, proposal.proposalId);
}

export const FROM_AGENT_QUERY = { name: 'from', value: 'agent' } as const;

/**
 * The decision page for a person an external agent sent there: the dashboard
 * sends them back to the agent and closes the tab once they have answered.
 */
export function agentDecisionUrl(decisionUrl: string): string {
  const url = new URL(decisionUrl);
  url.searchParams.set(FROM_AGENT_QUERY.name, FROM_AGENT_QUERY.value);
  return url.toString();
}

/**
 * What an agent is told when a request carries a price it is not shown.
 *
 * The estimate is a **route**, not a number: `estimateRef` names a pricing GET
 * that nobody has called yet — the guard deliberately never does — so at the
 * moment the refusal is written there is no figure to hand over, and there
 * never was one to summarise. What can be said truthfully is that a price
 * exists and who can see it, and saying that is the difference between an agent
 * that reports "I asked to add a node" and one that reports "I asked to add a
 * node, and it costs something I could not read".
 *
 * Said once, here, because two surfaces have to say the same thing and they
 * word their waits separately.
 */
export const ESTIMATE_WITHHELD_NOTE =
  'This request has a cost estimate attached and you are NOT being shown it — ' +
  'the person deciding reads it on that page. Tell the user this action has a ' +
  'price you cannot see; do not describe it as free and do not invent a figure.';

/** The fields a refusal carries so a client can present the wait as a wait. */
export interface ProposalRefusal extends ToldOfRequest {
  proposalId: string;
  action: string;
  sentence: string;
  offersAlways: boolean;
  decideUrl?: string;
  expiresAt?: string;
  /**
   * True when a price is attached to this request and is not in this object.
   *
   * The fact, never the pointer. `estimateRef` is an API path, and a path is
   * the one value a model turns into a call it cannot make: no tool publishes
   * an arbitrary GET, and one that did would hand a model every route its
   * credential can reach, around the tool list that decides what it may reach.
   * So the reference stays behind the guard and what leaves is the bit a client
   * can act on — including the agent, whose only honest action is to say so.
   */
  estimateWithheld: boolean;
  /**
   * What happens if the person allows it, when the route said so.
   *
   * Kept, where `estimateRef` is deliberately dropped, and the difference is
   * the rule this reader follows: a field is admitted by what it lets a reader
   * *do*. A path lets a model do nothing but guess at a call; a sentence lets
   * it tell the person what it asked for and what that would do — which is the
   * one thing an agent parked on a wait is actually able to contribute.
   */
  consequence?: string;
  /** Set when allowing it takes typing this name: the thing being removed. */
  nameToType?: string;
  /** What it was asked with, as stored for whoever answers: nothing secret in it. */
  parameters?: ShownParameter[];
}

const isShown = (value: unknown): value is ShownParameter => {
  const { name, value: said } = (value ?? {}) as Partial<ShownParameter>;
  return typeof name === 'string' && typeof said === 'string';
};

/**
 * Read a proposal refusal off an API error body — and only a proposal refusal.
 *
 * Deliberately a narrow reader instead of a general "carry the body along":
 * the fields named here are the ones a client is meant to show a person, and a
 * generic bag would sooner or later carry a body that had no business leaving
 * the guard. Fail-closed: anything missing and this is not a proposal.
 *
 * `estimateRef` is read and **not kept**: a field is admitted here by what it
 * lets a reader do, and the pricing route lets a model do nothing but guess at
 * a call. Its existence is kept instead — see {@link ESTIMATE_WITHHELD_NOTE}.
 */
export function readProposalRefusal(
  body: unknown,
): ProposalRefusal | undefined {
  if (!body || typeof body !== 'object') return undefined;
  const b = body as Record<string, unknown>;
  if (b.code !== ACTION_PROPOSAL_CODE) return undefined;
  if (typeof b.proposalId !== 'string' || typeof b.sentence !== 'string') {
    return undefined;
  }
  return {
    proposalId: b.proposalId,
    action: typeof b.action === 'string' ? b.action : '',
    sentence: b.sentence,
    offersAlways: b.offersAlways === true,
    decideUrl: typeof b.decideUrl === 'string' ? b.decideUrl : undefined,
    expiresAt: typeof b.expiresAt === 'string' ? b.expiresAt : undefined,
    estimateWithheld: typeof b.estimateRef === 'string' && !!b.estimateRef,
    consequence: typeof b.consequence === 'string' ? b.consequence : undefined,
    nameToType: typeof b.nameToType === 'string' ? b.nameToType : undefined,
    parameters: Array.isArray(b.parameters)
      ? b.parameters
          .filter(isShown)
          .map(({ name, value, in: from, choice }) => ({
            name,
            value,
            ...(from === 'query' || from === 'body' ? { in: from } : {}),
            ...(choice === true ? { choice } : {}),
          }))
      : undefined,
    ...readTold(b),
  };
}

/** Whether a proposal is still answerable. */
export function isProposalLive(
  proposal: { status: string; expiresAt?: Date | null },
  now = new Date(),
): boolean {
  if (proposal.status !== PROPOSAL_STATUS.PENDING) return false;
  return !proposal.expiresAt || proposal.expiresAt.getTime() > now.getTime();
}
