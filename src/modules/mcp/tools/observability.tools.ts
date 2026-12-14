import { z } from 'zod';
import { AppLogsQueryDto } from '../../observability/dto/app-logs-query.dto';
import { MCP_SCOPE } from '../constants/mcp-scopes';
import {
  coerceNumber,
  defineTool,
  resolveClusterId,
  ToolDef,
} from './mcp-tool.util';
import { untrustedDeep } from './untrusted-text';

/** Path-segment safety: an id from a model is input, not a literal. */
const enc = encodeURIComponent;

const ALERT_TEXT_MAX = 500;

/** Parse a compact relative window ("15m", "1h", "6h", "2d", "1w") to milliseconds. */
function durationToMs(since: string): number | undefined {
  const match = /^(\d+)\s*([mhdw])$/.exec(since.trim().toLowerCase());
  if (!match) return undefined;
  const value = Number(match[1]);
  const unitMs: Record<string, number> = {
    m: 60_000,
    h: 3_600_000,
    d: 86_400_000,
    w: 604_800_000,
  };
  return value * unitMs[match[2]];
}

/**
 * Application logs from Loki, edge HTTP traffic from Traefik, alert history,
 * and where the installation's alerts are delivered.
 */
export const OBSERVABILITY_TOOLS: ToolDef[] = [
  defineTool({
    name: 'app_traffic',
    summary:
      'Requests, status codes, error rate and latency of an application at the edge (window: "5m", "1h").',
    routes: ['GET /observability/applications/:id/traffic'],
    description:
      'HTTP traffic for one application, measured at the ingress: request rate, status-code breakdown, error percentages and latency. Works for every routable app with no instrumentation — use it to answer "is my API healthy / slow / erroring" and to decide which window to then inspect with app_logs. Pass the application id (from app_list). `window` is the averaging window ("1m", "5m", "1h"); widen it for low-traffic apps, where a short window reads as zero. For what visitors get right now read "5m": a wider window averages in episodes that already ended, so errors an hour ago and slowness now read as one; read "1h" beside it only to compare. A percentile is interpolated inside one bucket of bucket_boundaries_seconds: a p95 of 4.7 between 2.5 and 5 means somewhere in that range. The reading gives no latency per status code, so never say the slow requests are the failing ones. An app with no public HTTP route returns is_routable=false and null metrics — that is not an error, it simply has no edge traffic. IMPORTANT: when latency.estimates_are_coarse is true, the percentiles are artefacts of a sparse histogram — quote latency.mean_seconds instead and say the percentiles are unreliable until the cluster ships tuned buckets.',
    scope: MCP_SCOPE.OBS_READ,
    inputSchema: {
      id: z.string(),
      window: z
        .string()
        .regex(/^\d+[smhd]$/)
        .optional(),
    },
    // The route builds the same envelope this tool used to assemble by hand —
    // app_id, app_name, namespace, is_routable, traefik_service, window,
    // traffic — plus cluster_id and queried_at, and it carries AppAccessGuard.
    run: (args, ctx) =>
      ctx.api.get(`/observability/applications/${enc(args.id)}/traffic`, {
        window: args.window,
      }),
  }),
  defineTool({
    name: 'registry_traffic',
    routes: ['GET /registry/traffic'],
    description:
      "What the installation's own image registry carried over a window (1h, 24h, 7d, 30d): pulls and pushes, refused requests (over an application quota, an upload too large, over the rate limit), failures, bytes in and out, and the busiest five minutes in each direction. Every push from a build and every pull by a cluster goes through it, so use it to answer \"are we saturating the registry or the control cluster's bandwidth\" and, when it keeps images in a bucket, how much was read from the bucket (what the bucket's provider may bill as outgoing traffic). Totals for the whole installation, naming no application. On an installation that keeps images on GHCR every figure is zero.",
    scope: MCP_SCOPE.INFRA_READ,
    inputSchema: {
      window: z.enum(['1h', '24h', '7d', '30d']).optional(),
    },
    run: (args, ctx) =>
      ctx.api.get('/registry/traffic', { window: args.window }),
  }),
  defineTool({
    name: 'traffic_watch',
    routes: ['GET /observability/traffic'],
    description:
      'The installation-wide traffic picture, against the thresholds that raise alerts: for each node, the bandwidth on its public interface (sustained over ten minutes) and the outgoing traffic this month would reach at the last seven days pace against what its provider includes (null = not metered); for each cluster, requests per second now and over the six hours before (a surge is now at least spikeFactor times before, above spikeMinRps), requests turned away by a rate limit and requests that got a server error in the last ten minutes. Use it to answer "are we saturating the network", "is a surge of visitors arriving", "are people being refused or seeing errors". Pair with registry_traffic for image pulls and with node metrics for memory and CPU.',
    scope: MCP_SCOPE.INFRA_READ,
    inputSchema: {},
    run: (_args, ctx) => ctx.api.get('/observability/traffic'),
  }),
  defineTool({
    name: 'installation_now',
    routes: ['GET /observability/now'],
    description:
      'One reading of everything that runs out first under a crowd: each node (CPU %, memory %, Mbit/s on its public link, the month at this week pace against what its provider includes), requests at each cluster door (now and before, rate-limited, server errors), the platform components (API, database, identity provider, registry...) against their CPU and memory limits with restarts, the image registry over the last hour, the demo spaces in use and the waiting list, and the names of the alerts firing, with the thresholds that raise them. Use it first to answer "are we holding up", then drill into traffic_watch, registry_traffic or app_traffic.',
    scope: MCP_SCOPE.INFRA_READ,
    inputSchema: {},
    run: (_args, ctx) => ctx.api.get('/observability/now'),
  }),
  defineTool({
    name: 'app_capacity_advice',
    routes: ['GET /observability/applications/:id/capacity-advice'],
    description:
      'Whether one application needs more copies, a node to put them on, or neither, judged on the last minutes: CPU throttling, CPU and memory against their limits, failed health checks, copies waiting for a node and the autoscaler. advice is none, add_replicas (saturated, and next_copy says whether another copy fits, fits in the margin kept free on each node (no node added), or makes the scaling group add a node), add_node (another copy has nowhere to run), wait_for_node, raise_autoscale_max, autoscaler_adding, one_copy_only (data on each copy: more copies do not share the load), watch_memory or unknown. reasons lists what crossed a threshold. It advises; changing the count is app_scale.',
    scope: MCP_SCOPE.OBS_READ,
    inputSchema: { id: z.string() },
    run: (args, ctx) =>
      ctx.api.get(
        `/observability/applications/${enc(args.id)}/capacity-advice`,
      ),
  }),
  defineTool({
    name: 'app_health_checks',
    routes: ['GET /observability/applications/:id/health-checks'],
    description:
      "How often one application's health checks failed in the last hour, as the cluster recorded them: readiness failures (each can take a copy out of the route; with no other copy ready, visitors get errors) with readiness_busy, the part where the copy was too slow to answer (busy) rather than not listening while it starts or stops, liveness and startup failures, and copies restarted by their liveness check. These catch gaps shorter than metrics are sampled at, so check them when app_traffic shows server errors but CPU and memory look fine. read=false means the cluster could not be asked: the counts are unknown, not zero. More replicas keep the route open when one copy is busy.",
    scope: MCP_SCOPE.OBS_READ,
    inputSchema: { id: z.string() },
    run: (args, ctx) =>
      ctx.api.get(`/observability/applications/${enc(args.id)}/health-checks`),
  }),
  defineTool({
    name: 'app_alerts',
    summary:
      'Alerts of an application, newest first; firing_only=true for the ones firing now.',
    routes: ['GET /observability/applications/:id/alerts'],
    description:
      'Alert history for one application — what Alertmanager fired for it, newest first, one row per episode (repeats while a condition persists update the row, they do not stack). Pass the application id (from app_list). Use it to answer "has this app been alerting", "is anything wrong right now", or to give context before reading logs. Set firing_only=true for just the active ones. Each alert has: status (firing | resolved), severity, a human summary, and timings. IMPORTANT: when resolved_by is "timeout", the alert stopped reporting without a resolve signal — treat ends_at as approximate ("last seen at", not "recovered at"), do not state the app recovered at that exact time. Absence of alerts means none were recorded, not that the app is necessarily healthy — pair with app_traffic for a live read.',
    scope: MCP_SCOPE.OBS_READ,
    inputSchema: {
      id: z.string(),
      firing_only: z.boolean().optional(),
      limit: coerceNumber(z.number().int().positive().max(200)).optional(),
    },
    // The route flattens each episode to the same fields this tool used to
    // flatten by hand, and counts the firing ones itself. `app_name` comes off
    // the rows rather than from a second read of the application: with no
    // alerts there is no name to report, which is honest — and the id the
    // caller passed is echoed either way.
    run: async (args, ctx) => {
      const page = await ctx.api.get<{
        alerts: Array<Record<string, unknown>>;
        firing: number;
      }>(`/observability/applications/${enc(args.id)}/alerts`, {
        status: args.firing_only ? 'firing' : undefined,
        limit: args.limit ?? 50,
      });
      return {
        app_id: args.id,
        app_name: page.alerts[0]?.application_slug,
        firing: page.firing,
        alerts: page.alerts,
      };
    },
    forModel: (data) => untrustedDeep(data, ALERT_TEXT_MAX),
  }),
  defineTool({
    name: 'log_sources',
    routes: ['GET /observability/clusters/:clusterId/apps/log-sources'],
    description:
      'List the queryable log sources for a cluster: the exact `app` and `namespace` label values Loki has indexed. Call this BEFORE app_logs whenever you do not already know the exact label — they are lowercase indexed labels (e.g. app "flui-web", namespace "flui-control"), NOT display names. app_logs uses exact-match, so a guessed name returns nothing. clusterId is optional: omitted with a single cluster, it is resolved automatically.',
    scope: MCP_SCOPE.OBS_READ,
    inputSchema: { clusterId: z.string().optional() },
    // Over the wire, on a route added for it. The label inventory of a whole
    // cluster names every tenant's applications and namespaces, so the route
    // sits behind the infrastructure section — the same gate as `loki/debug`
    // beside it. A tenant does not need this at all: their own application's
    // logs are read by id, with no discovery step.
    run: async (args, ctx) =>
      ctx.api.get(
        `/observability/clusters/${enc(
          await resolveClusterId(ctx, args.clusterId),
        )}/apps/log-sources`,
      ),
  }),
  defineTool({
    name: 'app_logs',
    summary:
      "Show an application's recent logs to the user (pass applicationId). You see only counts, never the lines.",
    routes: [
      'GET /observability/applications/:id/logs',
      'GET /observability/clusters/:clusterId/apps/logs',
    ],
    description:
      'Fetch recent application logs and DISPLAY them to the user. PREFER `applicationId` (from app_list): it reads the logs of that one application through its own record, needs no labels and no cluster, and is the only form available to a caller who may operate applications but not search the whole cluster. Without it this becomes a cluster-wide label search: clusterId is optional (a single cluster is resolved automatically), and `app` and `namespace` are then EXACT lowercase indexed labels (e.g. "flui-web", "flui-control"), not display names — if unsure, call log_sources first. Narrow what is shown with filters: level, free-text search, stream, container, and a time window. Time window: pass `since` as a relative window ("15m", "1h", "6h", "24h", "2d", "7d") or `start`/`end` ISO timestamps; default is the last 24h. For an open-ended request prefer a SHORT window (since="1h") or ask the user which app and window they want, instead of dumping 24h. IMPORTANT: you receive only metadata about the result (counts), never the log lines — do not summarize, quote, or diagnose log contents from this call. If the user wants analysis, they select specific lines in the viewer and those lines are sent to you as text.',
    scope: MCP_SCOPE.OBS_READ,
    inputSchema: {
      applicationId: z.string().optional(),
      clusterId: z.string().optional(),
      namespace: z.string().optional(),
      app: z.string().optional(),
      container: z.string().optional(),
      stream: z.enum(['stdout', 'stderr']).optional(),
      level: z.string().optional(),
      search: z.string().optional(),
      since: z.string().optional(),
      tail: coerceNumber(z.number().int().positive().max(10000)).optional(),
      start: z.string().optional(),
      end: z.string().optional(),
    },
    run: async (args, ctx) => {
      const { applicationId, clusterId, since, ...rest } = args;
      // Relative window is a convenience for the model; an explicit start wins.
      let start = rest.start;
      if (!start && since) {
        const ms = durationToMs(since);
        if (ms) start = new Date(Date.now() - ms).toISOString();
      }
      const query: AppLogsQueryDto = { tail: 200, ...rest, start };

      // Naming an application takes the route that belongs to it, and that is
      // the branch that matters for everyone who is not an administrator. The
      // cluster-wide search below reads every tenant's namespace at once, so it
      // sits behind the boolean; converting this tool to HTTP inherited that
      // gate and, with it, took the logs away from the operator — and from the
      // sandbox guest — who may operate an application but not search a
      // cluster. Here the namespace and the container come off the application
      // row instead of from the caller, so `AppAccessGuard` on the route can
      // answer the only question there is: is this application yours.
      if (applicationId) {
        return ctx.api.get(
          `/observability/applications/${enc(applicationId)}/logs`,
          {
            // The label filters are dropped rather than forwarded: the route
            // derives both from the application row, and a `namespace` the
            // model guessed would either be ignored or contradict it.
            stream: query.stream,
            level: query.level,
            search: query.search,
            tail: query.tail,
            start: query.start,
            end: query.end,
          },
        );
      }

      // Decision 6 pairs giving the cluster-wide route the infrastructure
      // section with moving `flui app logs` to the per-application route; until
      // then it stays on the boolean, and this is the branch an administrator
      // reaches when they search by label across a whole cluster.
      return ctx.api.get(
        `/observability/clusters/${enc(
          await resolveClusterId(ctx, clusterId),
        )}/apps/logs`,
        query as unknown as Record<string, unknown>,
      );
    },
    // Logs are bulky AND deterministic: the model gets only metadata, the full
    // logs are rendered to the user. The model must NOT analyze from this — a
    // re-query would still only return metadata. Analysis is done on the lines
    // the user selects in the viewer (sent back as plain text).
    forModel: (data) => {
      const d = data as {
        app?: string;
        namespace?: string;
        count?: number;
        logs?: unknown[];
      };
      const count = d.count ?? d.logs?.length ?? 0;
      if (count === 0) {
        // A common cause is an app/namespace that is not an exact indexed label.
        // Steer to discovery instead of letting the model repeat the same query.
        return {
          app: d.app,
          namespace: d.namespace,
          count: 0,
          displayed: true,
          note: 'No log lines matched. The app or namespace may not be an exact match (they are lowercase, e.g. "flui-web"/"flui-control"), or the time window is too narrow. List the available log sources to get valid names, or widen the time window, then try once more — do not repeat the same query. Phrase any explanation to the user in plain terms, without internal tool or parameter names.',
        };
      }
      return {
        app: d.app,
        count,
        displayed: true,
        note: 'The matching lines are rendered to the user and are NOT included in this result, so do not claim to quote or analyze them from here. Tell the user the logs are displayed. If they want analysis they will select specific lines and send them as text in a later message — analyze THOSE directly when they arrive.',
      };
    },
  }),
  defineTool({
    name: 'alert_destination_list',
    routes: ['GET /observability/alert-destinations'],
    description:
      'List where this installation sends its alerts besides the dashboard bell and the built-in administrator email: email addresses and signed webhooks, each with the least severity it receives (warning or critical), its scope ("infrastructure" or "all" applications\' alerts too), whether it is enabled, and how its last delivery went (last_status is the HTTP status a webhook answered, "sent" for an email, or "failed" with last_error). Signing secrets are never returned.',
    scope: MCP_SCOPE.INFRA_READ,
    inputSchema: {},
    run: (_args, ctx) => ctx.api.get('/observability/alert-destinations'),
  }),
  defineTool({
    name: 'alert_destination_add',
    routes: ['POST /observability/alert-destinations'],
    description:
      'Add somewhere this installation sends its alerts: kind "email" with an address, or kind "webhook" with a public https URL that receives a signed JSON POST ({ alert, severity, state, summary, description, application, node, startsAt, endsAt, installation }). min_severity is the least severe alert it receives: "critical" (default) or "warning". scope is what it hears: "infrastructure" (default: only alerts no application owns — nodes, disks, certificates, platform backups) or "all" (every application\'s alerts too), which is refused unless the person you act for has the data:access permission. Addresses inside the installation\'s own network are refused. IMPORTANT: a webhook\'s signing secret is shown once to whoever creates it and is withheld from you — if the receiver must verify signatures, tell the person to add the webhook themselves from the dashboard or with `flui alerts destination add`, where they will see the secret. Follow up with alert_destination_test to check it receives.',
    scope: MCP_SCOPE.INFRA_WRITE,
    inputSchema: {
      kind: z.enum(['email', 'webhook']),
      target: z.string().describe('An email address, or an https URL.'),
      min_severity: z.enum(['warning', 'critical']).optional(),
      scope: z.enum(['infrastructure', 'all']).optional(),
    },
    run: (args, ctx) =>
      ctx.api.post('/observability/alert-destinations', {
        kind: args.kind,
        target: args.target,
        minSeverity: args.min_severity,
        scope: args.scope,
      }),
    forModel: (data) => {
      const { secret, ...rest } = (data ?? {}) as Record<string, unknown>;
      return secret
        ? {
            ...rest,
            note: 'The signing secret was generated and is not shown to agents. Nobody can retrieve it later; if the receiver verifies signatures, a person has to add this webhook again themselves to see it.',
          }
        : rest;
    },
  }),
  defineTool({
    name: 'alert_destination_remove',
    routes: ['DELETE /observability/alert-destinations/:id'],
    description:
      'Remove an alert destination (id from alert_destination_list). Alerts stop being sent there; the dashboard bell and the built-in administrator email are not affected.',
    scope: MCP_SCOPE.INFRA_WRITE,
    inputSchema: { id: z.string() },
    run: async (args, ctx) => {
      await ctx.api.delete(`/observability/alert-destinations/${enc(args.id)}`);
      return { id: args.id, removed: true };
    },
  }),
  defineTool({
    name: 'alert_destination_test',
    routes: ['POST /observability/alert-destinations/:id/test'],
    description:
      'Send a synthetic FluiTestAlert to one alert destination (id from alert_destination_list), whatever its severity floor, and report whether it arrived: ok, status (HTTP status or "sent") and error. A failure here is the destination\'s answer, not a problem with the alert itself.',
    scope: MCP_SCOPE.INFRA_WRITE,
    inputSchema: { id: z.string() },
    run: (args, ctx) =>
      ctx.api.post(`/observability/alert-destinations/${enc(args.id)}/test`),
  }),
];
