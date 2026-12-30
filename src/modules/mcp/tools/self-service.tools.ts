import { z } from 'zod';
import { RELEASE } from '../../../config/release.config';
import { MCP_SCOPE, McpScope } from '../constants/mcp-scopes';
import { ASSISTANT_AGENT_KEY_ID } from '../../auth/utils/actor-surface';
import { enc } from './application-views.util';
import {
  coerceBoolean,
  coerceNumber,
  defineTool,
  startedOutcome,
  ToolDef,
} from './mcp-tool.util';
import {
  assertQuantities,
  containersView,
  credentialShaped,
  metricsView,
  previousGoodRevision,
  readOrAbsent,
  reconcileView,
  resourceSpec,
  Revision,
  revisionLine,
  SectionsView,
  SelfView,
  TrialLimits,
  TrialSession,
  trialView,
  variablesPath,
  VariablesView,
  variablesView,
} from './self-service.views';

/**
 * What a person can do for their own application, and for their own standing,
 * without an operator in the room.
 *
 * The batch these tools belong to is the first one aimed at a trial guest, and
 * the reason they are worth having is not that the routes were shut — every one
 * of them is already open to a guest — but that no tool named them, so an agent
 * holding a guest's credential could deploy an application and then had no way
 * to undo it, resize it, re-read its configuration, see whether the change took,
 * or say what it was not allowed to try. The fence needed no change for any of
 * this: a tool that declares its `routes` is offered or hidden by
 * `sandbox-tool-visibility.ts` on its own.
 *
 * Three intents, in the order somebody meets them:
 *
 *  - **put it back** — `app_rollback`, `app_set_resources`, `app_crash_apply`,
 *    `app_reconcile`;
 *  - **see that it worked** — `app_metrics`;
 *  - **know your own edge** — `app_variables`, `app_variable_set` (the
 *    non-secret half only), and `my_permissions`.
 *
 * What each payload is turned into lives in `self-service.views.ts`.
 */

interface Amounts {
  requests?: { cpu?: string | null; memory?: string | null } | null;
  limits?: { cpu?: string | null; memory?: string | null } | null;
}

interface ProposedChange {
  proposal: { consequence: Amounts } | null;
}

/** Sent back as they were read, so the person sees them and nothing else is applied. */
function amountsOf(change: Amounts) {
  const said = (group: Amounts['limits']) => {
    const values = Object.entries({
      cpu: group?.cpu,
      memory: group?.memory,
    }).filter(([, value]) => value != null);
    return values.length ? Object.fromEntries(values) : undefined;
  };
  return { requests: said(change.requests), limits: said(change.limits) };
}

export const SELF_SERVICE_TOOLS: ToolDef[] = [
  defineTool({
    name: 'my_permissions',
    summary:
      'What you may and may not do here (and what a trial leaves out). Read it before saying something is impossible.',
    routes: [
      'GET /me/permissions',
      'GET /me/sections',
      'GET /sandbox/session',
      'GET /sandbox/limits',
    ],
    description:
      'Which Flui instance you are connected to (its dashboard and API addresses and version), who you are acting as, what this installation lets that principal do, and what is out of reach because of a trial rather than because Flui cannot do it. Read this BEFORE telling somebody a capability is missing, and before attempting a whole plan that one refusal will stop halfway. It distinguishes the three refusals you can meet, which look alike and mean opposite things: a tool you were never handed (a scope on your credential), a resource you are not allowed on (a permission), and an area this trial does not include. Changes nothing.',
    // The read scope, and no scope of its own. A credential that may do nothing
    // at all should still be able to find out that it may do nothing at all —
    // a tool that reports the ceiling and is itself behind a ceiling would be
    // hidden from exactly the caller who needs it.
    scope: MCP_SCOPE.APP_READ,
    inputSchema: {},
    run: async (_args, ctx) => {
      const me = await ctx.api.get<SelfView>('/me/permissions');
      const sections = await ctx.api.get<SectionsView>('/me/sections');
      // The trial pair is asked for last and forgiven when absent: on a paid
      // instance neither route answers, and that absence IS the answer.
      const session = await readOrAbsent<TrialSession>(ctx, '/sandbox/session');
      const limits = session
        ? await readOrAbsent<TrialLimits>(ctx, '/sandbox/limits')
        : undefined;

      return {
        instance: {
          dashboardUrl: ctx.dashboardUrl ?? null,
          apiUrl: ctx.apiUrl ?? null,
          version: RELEASE.version,
        },
        you: { email: ctx.user.email, isAdmin: me.isAdmin ?? false },
        permissions: me.permissions ?? [],
        sections: {
          open: sections.sections ?? [],
          readOnly: sections.readOnlySections ?? [],
        },
        // Read off the request rather than fetched: these are properties of the
        // credential this very call arrived on, and nothing over the wire knows
        // them better than the context does.
        yourAgentCredential: {
          ...(me.temporaryInstancesOnly
            ? {
                limit:
                  'Temporary instances only: you create, update and remove temporary instances and what they run, and read the rest without its data or secrets. Changing anything permanent is refused; a person can lift the limit on the key.',
              }
            : {}),
          toolScopes: [...ctx.scopes].sort((a, b) => a.localeCompare(b)),
          missingScopes: Object.values(MCP_SCOPE)
            .filter((scope) => !ctx.scopes.has(scope))
            .sort((a, b) => a.localeCompare(b)),
          destructiveTools: ctx.allowDestructive
            ? 'offered with their scope; every call waits for a person to allow it, every time'
            : 'turned off on this instance by whoever runs it',
          note: 'These scopes decide which tools you are OFFERED, never what you may touch. A tool missing from your list will never work for any resource — that is a grant problem: ask for the scope with `credential_scope_request`, the person approves it at a link, then you reconnect. A tool you hold refusing one resource is a permission problem, fixed in `permissions` above.',
        },
        trial: trialView(session, limits),
      };
    },
  }),

  defineTool({
    name: 'app_rollback',
    routes: ['POST /applications/:id/rollback'],
    description:
      'Put an application back on a previous revision. Call it with just the application id to undo the most recent deploy — the last revision below the current one that did not fail is chosen and named in the answer. Pass revisionNumber (from app_events, which records every deploy and rollback) or buildId (from app_releases) to go somewhere specific. It brings back the image, variables, resources and number of copies of that revision; configuration files, the start command, volumes, ports, automatic scaling and the health check stay as they are now. The answer says it in rollback: restores, keeps, and changedSince, the kept settings that have changed since that revision (null when it did not record them): tell the person when it is not empty. image says exact when the very image that ran comes back, tag when only its tag is known and may mean something else today. A person has to allow it first. This starts a background operation: follow it with operation_status, passing applicationId, and do not tell anyone it is back until that says done. When the application follows its branch (deployOnPush in app_get), the next push builds and releases a newer version over it.',
    scope: MCP_SCOPE.APP_WRITE,
    inputSchema: {
      id: z.string(),
      revisionNumber: coerceNumber(z.number().int().positive()).optional(),
      buildId: z.string().optional(),
      reason: z.string().optional(),
    },
    run: async (args, ctx) => {
      let revisionNumber = args.revisionNumber;
      let chosen: string | undefined;

      if (!revisionNumber && !args.buildId) {
        // The preparatory read, and not a route this tool is *about*: the
        // rollback is decided on the route below, which is where the gate is.
        const revisions = await ctx.api.get<Revision[]>(
          `/applications/${enc(args.id)}/revisions`,
        );
        const target = previousGoodRevision(revisions);
        if (!target) {
          throw new Error(
            revisions.length
              ? `Nothing to roll back to: this application has no earlier revision that did not fail. Its revisions are: ${revisions.map(revisionLine).join('; ')}. Deploy a known-good image instead.`
              : 'Nothing to roll back to: this application has no recorded revisions. It has never been deployed through Flui, so there is no earlier state to return to.',
          );
        }
        revisionNumber = target.revisionNumber;
        chosen = revisionLine(target);
      }

      const operation = await ctx.api.post<{
        id?: string;
        status?: string;
        metadata?: { rollback?: unknown };
      }>(`/applications/${enc(args.id)}/rollback`, {
        revisionNumber,
        buildId: args.buildId,
        reason: args.reason,
      });
      return {
        applicationId: args.id,
        rollingBackTo: chosen ?? `revision ${revisionNumber ?? args.buildId}`,
        ...(operation.metadata?.rollback
          ? { rollback: operation.metadata.rollback }
          : {}),
        // Said whenever the tool picked, because the model did not: an agent
        // that reports "rolled back" without naming the target has told the
        // person nothing they can check.
        ...(chosen
          ? {
              chosenBy:
                'this tool, as the latest revision below the current one that did not fail — say which one, so the person can disagree',
            }
          : {}),
        ...startedOutcome(
          ctx,
          operation.id ?? '',
          operation.status ?? 'PENDING',
          'Rollback',
        ),
      };
    },
  }),

  defineTool({
    name: 'app_promotion_preview',
    routes: ['GET /applications/:id/promote/:sourceId'],
    description:
      'See what it would do to release on one application (id) the exact image another one (sourceId) ran, without building it again: typically staging to production, also in another project, or a component tried in a temporary instance to the permanent application of the same stack. Changes nothing. Leave revisionNumber out for the version the source runs now, or take one from app_events of the source. refusals say why it cannot be done, in words to repeat as they are; do not look for a way around them. confirmation, when it is not null, is something Flui does not know and only a person can accept: read it to them and wait for their answer. warnings, keeps and differences say what else to expect: only the image goes over, never variables, secrets, settings, volumes or data. alsoToRelease names the other components tried together with it in the temporary instance and not released yet: preview all of them before releasing the first, and tell the person if only some can go. Then call app_promote with the revisionNumber and digest of from.version.',
    scope: MCP_SCOPE.APP_READ,
    inputSchema: {
      id: z.string().describe('Application that would receive the version.'),
      sourceId: z.string().describe('Application the version comes from.'),
      revisionNumber: coerceNumber(z.number().int().positive()).optional(),
    },
    run: (args, ctx) =>
      ctx.api.get(
        `/applications/${enc(args.id)}/promote/${enc(args.sourceId)}${
          args.revisionNumber ? `?revisionNumber=${args.revisionNumber}` : ''
        }`,
      ),
    forModel: warningsOnce,
  }),

  defineTool({
    name: 'app_promote',
    routes: ['POST /applications/:id/promote/:sourceId'],
    description:
      'Release on one application (id) the exact image another one (sourceId) ran, without building it again. Call app_promotion_preview first, tell the person which version of which application goes where and what it warns about, and pass the revisionNumber and digest it showed: if the version is another image by then, this is refused. Only the image goes over. Pass acceptUnknownBuildValues only when the preview had a confirmation and the person, having read it, said yes; never decide that yourself. A person has to allow the call first. It is an ordinary release: app_rollback undoes it. This starts a background operation: follow it with operation_status, passing applicationId, and do not tell anyone it is live until that says done.',
    scope: MCP_SCOPE.APP_WRITE,
    inputSchema: {
      id: z.string().describe('Application that receives the version.'),
      sourceId: z.string().describe('Application the version comes from.'),
      revisionNumber: coerceNumber(z.number().int().positive()),
      digest: z.string().describe('from.version.digest of the preview.'),
      acceptUnknownBuildValues: coerceBoolean().optional(),
    },
    run: async ({ id, sourceId, ...body }, ctx) => {
      const operation = await ctx.api.post<{ id?: string; status?: string }>(
        `/applications/${enc(id)}/promote/${enc(sourceId)}`,
        body,
      );
      return {
        applicationId: id,
        promotedFrom: {
          applicationId: sourceId,
          revisionNumber: body.revisionNumber,
          digest: body.digest,
        },
        ...startedOutcome(
          ctx,
          operation.id ?? '',
          operation.status ?? 'PENDING',
          'Promotion',
        ),
      };
    },
  }),

  defineTool({
    name: 'app_set_resources',
    routes: [
      'PATCH /applications/:appId/resources',
      'POST /applications/:appId/resources/consequence',
    ],
    description:
      'Change how much CPU and memory an application may use. This is the cure for the OOMKilled that app_debug reports — where app_debug already carries an appliable suggestion, app_crash_apply applies exactly that. Raise the memory LIMIT, because a container is killed for crossing its limit, never for crossing its request — the request only reserves room on a node. Quantities are Kubernetes ones: cpu as cores ("1", "0.5") or millicores ("500m"), memory as "256Mi", "1Gi"; they are stored as whole Mi and millicores, and a limit below its request is refused. Only what you pass is changed; anything left out keeps its current value. The pods are replaced to apply it, so the application restarts. Pass dryRun first to write nothing and learn where the replicas would run with the new requests — on a node already there, on a node the scaling group would add (automatic) or only propose (manual), or nowhere yet — and say that consequence to the person before applying. THIS ASKS A PERSON when an agent calls it: stop and say what was asked for; once they allow it Flui does it by itself, so read the outcome with `request_get` and do not call again.',
    scope: MCP_SCOPE.APP_WRITE,
    inputSchema: {
      id: z.string(),
      requests: resourceSpec
        .optional()
        .describe('Guaranteed minimums — what the scheduler reserves.'),
      limits: resourceSpec
        .optional()
        .describe('Hard ceilings — crossing the memory one kills the pod.'),
      containerName: z
        .string()
        .optional()
        .describe('Defaults to the first container.'),
      dryRun: z
        .boolean()
        .optional()
        .describe(
          'Write nothing: return the values as they would be stored, whether they would be refused, and where the replicas would run.',
        ),
    },
    run: (args, ctx) => {
      if (!args.requests && !args.limits) {
        throw new Error(
          'Nothing to change: pass requests, limits, or both. Reading the current values is app_status.',
        );
      }
      assertQuantities(args.requests);
      assertQuantities(args.limits);
      if (args.dryRun) {
        return ctx.api.post(
          `/applications/${enc(args.id)}/resources/consequence`,
          {
            requests: args.requests,
            limits: args.limits,
            containerName: args.containerName,
          },
        );
      }
      return ctx.api.patch(`/applications/${enc(args.id)}/resources`, {
        requests: args.requests,
        limits: args.limits,
        containerName: args.containerName,
      });
    },
    forModel: containersView,
  }),

  defineTool({
    name: 'app_resource_proposal',
    routes: ['GET /applications/:appId/resources/proposal'],
    description:
      'The memory change Flui proposes for an application, if any, and what applying it would do. Built from an open out-of-memory diagnosis and a week of memory use: a limit the app keeps reaching, or a reservation far below what it uses. Each proposal has its reasons, the values that would be written, where the replicas would then run (a node already there, a node a scaling group would add or only propose, or nowhere yet), whether the app stops while it restarts, and — when the limit rises — whether the app must also be configured to use the memory. `proposal` is null when nothing asks for a change. Writes nothing: tell the person the reasons and the consequence; only app_resource_proposal_apply changes anything.',
    scope: MCP_SCOPE.APP_READ,
    inputSchema: { id: z.string() },
    run: (args, ctx) =>
      ctx.api.get(`/applications/${enc(args.id)}/resources/proposal`),
  }),

  defineTool({
    name: 'app_resource_proposal_apply',
    routes: [
      'GET /applications/:appId/resources/proposal',
      'POST /applications/:appId/resources/proposal/apply',
    ],
    description:
      'Apply the memory change app_resource_proposal shows, as it stands now, and record who applied it and why. Call it only when the person has read the proposal and asked for it to be applied — never on your own initiative: a larger limit lets one application take memory promised to others, and a larger request can make a scaling group add a node. The pods are replaced, so the application restarts. Refused when nothing asks for a change any more. THIS ASKS A PERSON when an agent calls it: stop and say what was asked for; once they allow it Flui does it by itself, so read the outcome with `request_get` and do not call again.',
    scope: MCP_SCOPE.APP_WRITE,
    inputSchema: { id: z.string() },
    run: async (args, ctx) => {
      const path = `/applications/${enc(args.id)}/resources/proposal`;
      const { proposal } = await ctx.api.get<ProposedChange>(path);
      if (!proposal) {
        throw new Error(
          'Nothing asks for a change any more; the application fits what it has.',
        );
      }
      return ctx.api.post(`${path}/apply`, amountsOf(proposal.consequence));
    },
  }),

  defineTool({
    name: 'app_resource_proposal_defer',
    routes: ['POST /applications/:appId/resources/proposal/defer'],
    description:
      'Hold the memory change app_resource_proposal shows until the maintenance window that governs the application opens, instead of applying it now. Only when the person asked for it at the next window. Flui reads the evidence again when the window opens: a reason that went away drops it, a change with nowhere to run is raised instead of applied. Refused with the reason when no window is set (app_maintenance says so). Returns the held change with `runAt` and its `id` for app_deferred_cancel.',
    scope: MCP_SCOPE.APP_WRITE,
    inputSchema: { id: z.string() },
    run: (args, ctx) =>
      ctx.api.post(`/applications/${enc(args.id)}/resources/proposal/defer`),
  }),

  defineTool({
    name: 'app_maintenance',
    routes: [
      'GET /applications/:id/maintenance',
      'GET /applications/:id/deferred-actions',
    ],
    description:
      "Which maintenance window governs an application (its cluster's, its own, or none because it takes changes at any time), when it next opens, and the changes held for it with what became of each. `notice` says what the next window of its cluster will do (a server restarting, changes applied), from a day before it opens; null when it does nothing. Relay `says`.",
    scope: MCP_SCOPE.APP_READ,
    inputSchema: { id: z.string() },
    run: async (args, ctx) => ({
      ...(await ctx.api.get<Record<string, unknown>>(
        `/applications/${enc(args.id)}/maintenance`,
      )),
      deferred: await ctx.api.get(
        `/applications/${enc(args.id)}/deferred-actions`,
      ),
    }),
  }),

  defineTool({
    name: 'maintenance_notices',
    routes: ['GET /maintenance/notices'],
    description:
      "What the next maintenance windows will do to the applications the person can read: one notice per cluster, from a day before its window opens until the work is done, with the applications it touches. Empty when no window has anything to do. Relay each notice's `says`; times are in `opensAt`/`closesAt`.",
    scope: MCP_SCOPE.APP_READ,
    inputSchema: {},
    run: (_args, ctx) => ctx.api.get('/maintenance/notices'),
  }),

  defineTool({
    name: 'app_maintenance_set',
    routes: ['PUT /applications/:id/maintenance'],
    description:
      "Let an application follow its cluster's maintenance window (`follow`, the default), keep one of its own (`own`, with `window`), or take such changes at any time (`anytime`). Only when the person asks.",
    scope: MCP_SCOPE.APP_WRITE,
    inputSchema: {
      id: z.string(),
      mode: z.enum(['follow', 'own', 'anytime']),
      window: z
        .object({
          timezone: z.string(),
          slots: z
            .array(
              z.object({
                days: z
                  .array(
                    z.enum(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']),
                  )
                  .min(1),
                start: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
                durationMinutes: coerceNumber(
                  z.number().int().min(15).max(1440),
                ),
              }),
            )
            .min(1),
        })
        .optional(),
    },
    run: (args, ctx) =>
      ctx.api.put(`/applications/${enc(args.id)}/maintenance`, {
        mode: args.mode,
        window: args.window,
      }),
  }),

  defineTool({
    name: 'app_deferred_cancel',
    routes: ['DELETE /applications/:id/deferred-actions/:actionId'],
    description:
      'Cancel a change held for the maintenance window before it runs. Only a waiting one can be cancelled.',
    scope: MCP_SCOPE.APP_WRITE,
    inputSchema: { id: z.string(), actionId: z.string() },
    run: (args, ctx) =>
      ctx.api.delete(
        `/applications/${enc(args.id)}/deferred-actions/${enc(args.actionId)}`,
      ),
  }),

  defineTool({
    name: 'app_crash_apply',
    routes: [
      'GET /applications/:id/crash-diagnoses/:diagnosisId',
      'POST /applications/:id/crash-diagnoses/:diagnosisId/apply',
    ],
    description:
      'Accept the change a crash diagnosis proposes — today, a higher memory limit after an out-of-memory kill. app_debug shows the proposal as `suggestion`, with its diagnosisId and whether it is appliable; nothing is ever raised until this is called. Only the limit changes, not the memory reserved on a machine. The pods are replaced to apply it, so the application restarts, and the diagnosis is marked resolved. Refused when the diagnosis proposes nothing appliable or is already resolved. THIS ASKS A PERSON when an agent calls it: stop and say what was asked for; once they allow it Flui does it by itself, so read the outcome with `request_get` and do not call again.',
    scope: MCP_SCOPE.APP_WRITE,
    inputSchema: {
      id: z.string(),
      diagnosisId: z.string(),
    },
    run: async (args, ctx) => {
      const path = `/applications/${enc(args.id)}/crash-diagnoses/${enc(args.diagnosisId)}`;
      const { suggestedAction } = await ctx.api.get<{
        suggestedAction?: { payload?: Amounts | null } | null;
      }>(path);
      if (!suggestedAction?.payload) {
        throw new Error('This diagnosis proposes nothing Flui can apply.');
      }
      return ctx.api.post(`${path}/apply`, amountsOf(suggestedAction.payload));
    },
  }),

  defineTool({
    name: 'app_reconcile',
    routes: ['POST /applications/:id/reconcile'],
    description:
      'Bring an application back in line with what Flui has recorded for it. This is a change, never a way to look: to know how an application is, or what happened to it, use app_get, app_status or audit_event_list. Use it only when the person asks for it because the dashboard and the cluster disagree, or after something was changed outside Flui. It heals the drift only when the application is set to heal automatically; otherwise it observes and says so. Answers immediately — there is no operation to follow.',
    scope: MCP_SCOPE.APP_WRITE,
    inputSchema: { id: z.string() },
    run: (args, ctx) => ctx.api.post(`/applications/${enc(args.id)}/reconcile`),
    forModel: reconcileView,
  }),

  defineTool({
    name: 'app_metrics',
    summary:
      'CPU, memory, replicas and disk usage of an application, now or over time (sinceMinutes).',
    routes: [
      'GET /observability/applications/:id/metrics',
      'GET /observability/applications/:id/metrics/history',
    ],
    description:
      'CPU, memory, replicas, pod phases and disk usage for one application, measured by Prometheus. Use it to check that a change worked — after app_set_resources, app_scale or app_deploy — and to find the application that is filling its volume, which nothing else reports. It differs from app_status, which reads the cluster directly for the current replica counts: this one carries the network and disk figures app_status has no source for, and can look backwards. Pass sinceMinutes for a time series instead of the instant reading. When nothing has been measured it says so rather than answering zero.',
    scope: MCP_SCOPE.OBS_READ,
    inputSchema: {
      id: z.string(),
      sinceMinutes: coerceNumber(z.number().int().positive().max(10_080))
        .optional()
        .describe(
          'Look back this many minutes instead of reading the instant value. Up to a week.',
        ),
      step: z
        .string()
        .optional()
        .describe(
          'Resolution of a time series, e.g. "60s", "5m". With sinceMinutes only.',
        ),
    },
    run: (args, ctx) => {
      const base = `/observability/applications/${enc(args.id)}/metrics`;
      if (!args.sinceMinutes) return ctx.api.get(base);
      const end = new Date();
      const start = new Date(end.getTime() - args.sinceMinutes * 60_000);
      return ctx.api.get(`${base}/history`, {
        start: start.toISOString(),
        end: end.toISOString(),
        step: args.step,
      });
    },
    // Only the instant shape is projected. A history answer is a list of data
    // points whose fields the projection above does not recognise, and a view
    // that silently reshaped it into `measured: false` would report a healthy
    // application as unmeasured — so the range answer is passed through whole.
    forModel: (data) =>
      (data as { data_points?: unknown }).data_points
        ? data
        : metricsView(data),
  }),

  defineTool({
    name: 'app_variables',
    summary:
      "An application's variables: plain values, which secret keys are set, which still need a value. Secret values are never returned.",
    routes: ['GET /variables/applications/:appId'],
    description:
      "Read an application's configuration: the plain variables with their values, the sensitive keys that are configured, and the keys declared but still waiting for somebody to supply a value. A sensitive value is never returned here, by anybody, and cannot be — asking a second time does not help, and inventing one to fill the gap is the one thing you must not do. Read this before writing a variable, so you merge into what is there instead of guessing at it.",
    scope: MCP_SCOPE.APP_READ,
    inputSchema: { applicationId: z.string() },
    run: (args, ctx) => ctx.api.get(variablesPath(args.applicationId)),
    forModel: variablesView,
  }),

  defineTool({
    name: 'app_variable_set',
    routes: ['PUT /variables/applications/:appId'],
    description:
      'Set NON-SECRET configuration on an application — a hostname, a log level, a feature flag, a port. Values are written in clear text to a ConfigMap, so nothing confidential may go through here: passwords, API keys and tokens are delivered by a person with app_variable_request, and this tool refuses them rather than storing them in the open. Existing keys you do not name are left alone. The change reaches the running pods on the next deploy or restart, not immediately.',
    scope: MCP_SCOPE.APP_WRITE,
    inputSchema: {
      applicationId: z.string(),
      variables: z
        .record(z.string(), z.string())
        .describe(
          'Key/value pairs. Plain configuration only — never a secret.',
        ),
    },
    run: async (args, ctx) => {
      const entries = Object.entries(args.variables);
      if (!entries.length) {
        throw new Error(
          'Nothing to write: `variables` is empty. Reading them is app_variables.',
        );
      }

      // The state the product already holds, asked before anything is written.
      // A key it knows as sensitive is refused on evidence rather than on the
      // look of its name — and this is the check that matters, because it
      // catches the ordinary-looking key that a person has already delivered a
      // secret into.
      const before = await ctx.api.get<VariablesView>(
        variablesPath(args.applicationId),
      );
      const known = new Set([
        ...(before.sensitiveKeys ?? []),
        ...(before.pendingKeys ?? []),
      ]);

      const refusals = entries
        .map(([key, value]) =>
          known.has(key)
            ? `${key} — this application already holds it as a SENSITIVE variable; writing it in clear here would put a secret in a ConfigMap beside it.`
            : credentialShaped(key, value),
        )
        .filter((r): r is string => !!r);

      if (refusals.length) {
        // Nothing partial. Writing the acceptable half and refusing the rest
        // would leave the caller unsure which keys landed, and an agent that is
        // unsure writes them all again.
        throw new Error(
          `Refused, and nothing was written — not one of the ${entries.length} keys.\n${refusals.join('\n')}\n\nDeliver each of these with app_variable_request instead: it records the key as awaiting a value and hands the person a command that sends the value straight to encrypted storage, without it passing through you. Then call this tool again with only the remaining, non-secret keys.`,
        );
      }

      return ctx.api.put(`${variablesPath(args.applicationId)}?type=plain`, {
        data: args.variables,
      });
    },
    forModel: variablesView,
  }),
  defineTool({
    name: 'credential_scope_request',
    routes: ['PATCH /auth/api-keys/:id/scopes'],
    description:
      'Ask the PERSON you act for to add scopes to the API key you are connected with, when a tool you need is missing from your list. ' +
      'Your tool list is fixed by the scopes on your key: a tool you do not see will never work until the key carries its scope, and this is how you ask for it. ' +
      'It always waits for that person: you get `approval_required` with a link to hand them, and Flui applies it once they allow it: read the outcome with `request_get`. ' +
      'Once granted, reconnect to this server to see the new tools. Ask for the least that does the job, and say why.',
    scope: MCP_SCOPE.ONBOARDING_READ,
    inputSchema: {
      scopes: z
        .array(z.string())
        .min(1)
        .describe(
          'The mcp:* scopes to add, e.g. ["mcp:app:destructive"]. `my_permissions` lists the ones you lack.',
        ),
      reason: z
        .string()
        .max(200)
        .describe(
          'Why, in one line. The person reads it on the approval page before deciding.',
        ),
    },
    run: async (args, ctx) => {
      const keyId = ctx.actor?.keyId;
      if (!keyId || keyId === ASSISTANT_AGENT_KEY_ID) {
        return {
          state: 'no_key',
          note:
            'You are not connected with an API key of your own, so there is nothing to widen. ' +
            'Use `api_key_request` to ask the person for a key with the scopes you need.',
        };
      }
      const missing = args.scopes.filter((s) => !ctx.scopes.has(s as McpScope));
      if (!missing.length) {
        return {
          state: 'already_held',
          note: 'Your key already carries every scope you named. If a tool is still missing, reconnect to this server.',
        };
      }
      const updated = await ctx.api.patch<{ scopes?: string[] | null }>(
        `/auth/api-keys/${enc(keyId)}/scopes`,
        { add: missing, reason: args.reason },
      );
      return {
        state: 'granted',
        added: missing,
        scopes: updated?.scopes ?? null,
        note:
          'Granted. Your tool list was fixed when you connected: reconnect to this server ' +
          '(in Claude Code run `/mcp`, elsewhere restart the session) to see the new tools, then carry on.',
      };
    },
  }),
];

/** `noted` says in codes what `warnings` says in words. */
function warningsOnce(data: unknown): unknown {
  return data && typeof data === 'object'
    ? { ...data, noted: undefined }
    : data;
}
