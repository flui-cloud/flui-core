import { z } from 'zod';
import { MCP_SCOPE } from '../constants/mcp-scopes';
import { enc } from './application-views.util';
import {
  McpToolContext,
  ToolDef,
  coerceBoolean,
  coerceNumber,
  defineTool,
  resolveClusterId,
  startedOutcome,
} from './mcp-tool.util';
import { untrusted } from './untrusted-text';

const SIGN_IN_TEXT_MAX = 64;
const SSH_TEXT_MAX = 400;

type SignInRow = {
  user?: string;
  node?: string;
  address?: string;
  [key: string]: unknown;
};

type SshAccessRow = {
  problem?: string;
  personalKeys?: { comment?: string; [key: string]: unknown }[];
  [key: string]: unknown;
};

/** Key labels and problems come from the server's own files and sshd's answers: text, not instructions. */
function sshAccessView(data: unknown): unknown {
  const d = data as { nodes?: SshAccessRow[] } | null;
  if (!d?.nodes) return data;
  return {
    ...d,
    nodes: d.nodes.map((n) => ({
      ...n,
      ...(n.problem === undefined
        ? {}
        : { problem: untrusted(n.problem, SSH_TEXT_MAX) }),
      ...(n.personalKeys
        ? {
            personalKeys: n.personalKeys.map((k) => ({
              ...k,
              ...(k.comment === undefined
                ? {}
                : { comment: untrusted(k.comment, SIGN_IN_TEXT_MAX) }),
            })),
          }
        : {}),
    })),
  };
}

/** Accounts, nodes and addresses come from sshd's own lines on the node: text, not instructions. */
function securityView(overview: unknown): unknown {
  const o = overview as {
    access?: { signIns?: Record<string, SignInRow[]> };
  } | null;
  const signIns = o?.access?.signIns;
  if (!signIns) return overview;
  const clean = (rows: SignInRow[] = []) =>
    rows.map((r) => {
      const row: SignInRow = { ...r };
      for (const key of ['user', 'node', 'address'] as const) {
        if (r[key] !== undefined)
          row[key] = untrusted(r[key], SIGN_IN_TEXT_MAX);
      }
      return row;
    });
  return {
    ...o,
    access: {
      ...o.access,
      signIns: Object.fromEntries(
        Object.entries(signIns).map(([k, rows]) => [k, clean(rows)]),
      ),
    },
  };
}

/**
 * The tools that write to the machine room — and the reads that price them.
 *
 * ── Where the pause lives ──────────────────────────────────────────────────
 *
 * Nowhere in this file. Not one tool here asks whether it may proceed, keeps a
 * pending state, or offers a confirmation argument. Every one of them calls the
 * API over HTTP as the caller's own principal and **meets `ActionCycleGuard` on
 * the way in**, fifth in the global chain, where the route it lands on declares
 * `@ActionCycle`. That is the whole design and it is worth saying why the
 * obvious alternative is wrong: a confirmation the tool performed would be a
 * control the same credential skips by calling the route with `curl`, and the
 * credential — not the client — is what says an agent is acting.
 *
 * What the agent sees when the pause fires is not a failure. `runGated` turns
 * the guard's typed refusal into an `approval_required` result (or a URL
 * elicitation, for a client that declared one) with the page a person
 * decides on, and the agent's job is to stop, say what was asked for, and
 * read the outcome with `request_get` once somebody has answered: Flui carries
 * out what was allowed. See `action-cycle-wait.spec.ts`.
 *
 * ── The estimate ───────────────────────────────────────────────────────────
 *
 * A proposal that cannot say what the action costs is an approval given blind.
 * Every decorated route in this set that has a pricing GET names it in
 * `@ActionCycle({ estimate })`, and the same GET is published here as a read
 * tool so the agent can put the number in front of the person *before* it even
 * asks. The pairs are: add/remove a node and change autoscaling →
 * `cluster_capacity_plan`; resize a node → `cluster_node_scale_preview`; expand
 * storage → `cluster_storage_status`; redeploy a component →
 * `platform_component_list`.
 *
 * ── What is deliberately absent ────────────────────────────────────────────
 *
 * **Destroying a cluster.** Not an oversight and not caution: `cluster:destroy`
 * is carried by no agent scope at all, pinned in two places
 * (`api-key-scopes.spec.ts`, and `NO_SCOPE_CARRIES` in the route sentinel), so
 * a tool for it would be one every scoped credential is refused. Widening that
 * is a decision to take out loud, in those files, not a tool to add here.
 *
 * **Cordoning a node.** There is a route that uncordons and none that cordons —
 * cordoning only happens inside resize and removal. A tool for it would have to
 * invent the route.
 *
 * **Syncing the system domains.** The three `sync-*-domain` routes each want
 * the UUIDs of `flui-api` and `flui-web`, and nothing an agent can read hands
 * them over. A tool that guessed them would fail plausibly, which is the one
 * failure an agent cannot detect.
 */

/** Every route in this file is cluster-shaped; the id resolves the same way. */
const clusterArg = { clusterId: z.string().optional() };

const NODE_ID = z
  .string()
  .describe('Cluster node id, as reported by cluster_node_list.');

function encoded(...parts: string[]): string {
  return parts.map(encodeURIComponent).join('/');
}

/** What the async cluster routes answer with, in their snake-case shape. */
interface QueuedOperation {
  operation_id: string;
  status: string;
}

/**
 * The handle of an operation one of these routes just queued.
 *
 * Kept in one place because the shape is the cluster controller's, not the
 * application controller's: `operation_id` and a lowercase `status`, where
 * `startedOutcome` reads the terminal set in upper case. Normalising here means
 * "is it finished" is answered the same way for an install and for a node.
 */
function queued(
  ctx: McpToolContext,
  operation: QueuedOperation,
  label: string,
): ReturnType<typeof startedOutcome> {
  return startedOutcome(
    ctx,
    operation.operation_id,
    (operation.status ?? 'PENDING').toUpperCase(),
    label,
  );
}

/** A piece of a node's install log, as `GET .../log/chunk` answers it. */
interface InstallLogChunk {
  operationId?: string;
  status?: string;
  text?: string;
  since?: number;
  next?: number;
  more?: boolean;
  captured?: boolean;
  truncated?: boolean;
  done?: boolean;
  note?: string | null;
}

/**
 * A piece of a node's install log as the model is told about it: where it
 * starts and ends and how much it holds, never its lines — the same choice as
 * `app_logs`. The log is whatever the node's bootstrap printed, so it is read by
 * a person, and the model keeps only what following the install needs.
 */
function installLogView(data: unknown): unknown {
  const chunk = data as InstallLogChunk;
  const text = chunk.text ?? '';
  const lineBreaks = text.split('\n').length - 1;
  return {
    operationId: chunk.operationId,
    status: chunk.status,
    since: chunk.since,
    next: chunk.next,
    more: chunk.more,
    done: chunk.done,
    captured: chunk.captured,
    truncated: chunk.truncated,
    lines: text && !text.endsWith('\n') ? lineBreaks + 1 : lineBreaks,
    note: chunk.note,
    logLines:
      'Not included here, by design: a person reads them with `flui node logs <operationId>`, and for a new cluster on its progress page in the dashboard. Do not quote, summarise or diagnose the log from this result; for why a node install failed, use operation_status and point the person to the log.',
  };
}

export const INFRASTRUCTURE_OPERATION_TOOLS: ToolDef[] = [
  defineTool({
    name: 'cluster_maintenance',
    routes: [
      'GET /infrastructure/clusters/:id/maintenance-window',
      'GET /infrastructure/clusters/:id/deferred-actions',
    ],
    description:
      "A cluster's maintenance window — weekly slots in one time zone when changes that restart something may run — when it next opens, and every change held for it. Relay `says`.",
    scope: MCP_SCOPE.INFRA_READ,
    inputSchema: { clusterId: z.string().optional() },
    run: async (args, ctx) => {
      const clusterId = await resolveClusterId(ctx, args.clusterId);
      return {
        ...(await ctx.api.get<Record<string, unknown>>(
          `/infrastructure/clusters/${enc(clusterId)}/maintenance-window`,
        )),
        deferred: await ctx.api.get(
          `/infrastructure/clusters/${enc(clusterId)}/deferred-actions`,
        ),
      };
    },
  }),

  defineTool({
    name: 'cluster_egress',
    routes: ['GET /infrastructure/clusters/:id/egress-policy'],
    description:
      'Which ports the applications on a cluster may reach outside it, whoever owns them; open when no rule is set. Only a person with the egress permission changes it, from the dashboard or the CLI — no tool does.',
    scope: MCP_SCOPE.INFRA_READ,
    inputSchema: { clusterId: z.string().optional() },
    run: async (args, ctx) => {
      const clusterId = await resolveClusterId(ctx, args.clusterId);
      return ctx.api.get(
        `/infrastructure/clusters/${enc(clusterId)}/egress-policy`,
      );
    },
  }),

  defineTool({
    name: 'cluster_maintenance_set',
    routes: ['PUT /infrastructure/clusters/:id/maintenance-window'],
    description:
      "Set a cluster's maintenance window: weekly slots (days, HH:MM start, minutes) in one IANA time zone. THIS ASKS A PERSON: it passes through Flui's approval cycle when an agent calls it; stop and tell the user what was asked for. Once they allow it Flui does it by itself: read the outcome with `request_get`, do not call again.",
    scope: MCP_SCOPE.INFRA_WRITE,
    inputSchema: {
      clusterId: z.string().optional(),
      timezone: z.string(),
      slots: z
        .array(
          z.object({
            days: z
              .array(z.enum(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']))
              .min(1),
            start: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
            durationMinutes: coerceNumber(z.number().int().min(15).max(1440)),
          }),
        )
        .min(1),
    },
    run: async (args, ctx) => {
      const clusterId = await resolveClusterId(ctx, args.clusterId);
      return ctx.api.put(
        `/infrastructure/clusters/${enc(clusterId)}/maintenance-window`,
        {
          timezone: args.timezone,
          slots: args.slots,
        },
      );
    },
  }),

  defineTool({
    name: 'cluster_maintenance_clear',
    routes: ['DELETE /infrastructure/clusters/:id/maintenance-window'],
    description:
      "Remove a cluster's maintenance window. Changes already held keep their time. THIS ASKS A PERSON through the approval cycle when an agent calls it.",
    scope: MCP_SCOPE.INFRA_WRITE,
    inputSchema: { clusterId: z.string().optional() },
    run: async (args, ctx) => {
      const clusterId = await resolveClusterId(ctx, args.clusterId);
      return ctx.api.delete(
        `/infrastructure/clusters/${enc(clusterId)}/maintenance-window`,
      );
    },
  }),

  // ── Reads: what a change would cost, and what there is to change ─────────

  defineTool({
    name: 'cluster_capacity_plan',
    routes: ['GET /infrastructure/clusters/:id/capacity-plan'],
    description:
      'The master node\'s current capacity and the resize candidates for it, each with a monthly cost delta and its CPU `architecture`; an arm one can be chosen, but say this to the person first: "Arm server: apps deployed from a repository are built for x86 and will not run on it. Catalog apps run normally." This is the price tag on raising a scaling group\'s minimum, cluster_node_remove and cluster_autoscale_set — read it and tell the person the number BEFORE asking them to approve one of those, not after. Reports free/used/allocatable capacity and the current server type.',
    scope: MCP_SCOPE.INFRA_READ,
    inputSchema: clusterArg,
    run: async (args, ctx) => {
      const id = await resolveClusterId(ctx, args.clusterId);
      return ctx.api.get(
        `/infrastructure/clusters/${encoded(id)}/capacity-plan`,
      );
    },
  }),

  defineTool({
    name: 'cost_overview',
    routes: ['GET /infrastructure/costs'],
    description:
      'What the machines and volumes of every cluster cost, month by month and provider by provider, deleted clusters included, with the current month forecast to its end (spent so far plus what runs now, kept running). Amounts are excluding VAT, each in the `currency` beside it: `total` in the top-level one, further currencies in `otherTotals`, never added together or converted; `vat` says, per provider, whether a VAT-inclusive figure exists and at which rate the provider charges the account. Read only. Say "excluding VAT" when you quote a net figure, and never add VAT yourself. `unpriced` counts machines Flui could not price, left out of the totals; `listPriced` counts ones priced at today\'s list price because they predate the recorded price.',
    scope: MCP_SCOPE.INFRA_READ,
    inputSchema: {
      months: coerceNumber(z.number().int().min(1).max(24)).optional(),
    },
    run: (args, ctx) =>
      ctx.api.get(
        '/infrastructure/costs',
        args.months ? { months: args.months } : undefined,
      ),
    forModel: (data) => costsForModel(data as CostsWire),
  }),

  defineTool({
    name: 'server_type_list',
    routes: ['GET /management/providers/:provider/node-sizes'],
    description:
      'The server types a provider sells that Flui can create a cluster with or resize a node to, each with cores, memory (GB), disk, prices per location, availability and CPU `architecture`, arm ones included. An arm type is accepted; when one is chosen, tell the person: "Arm server: apps deployed from a repository are built for x86 and will not run on it. Catalog apps run normally." Pass `region` to keep only the types on sale there. Read-only. Take `nodeSize` for cluster_create and `targetServerType` for cluster_node_resize from here, never from memory.',
    scope: MCP_SCOPE.INFRA_READ,
    inputSchema: {
      provider: z
        .string()
        .describe('Cloud provider key, e.g. `hetzner`, `scaleway`, `ovh`.'),
      region: z
        .string()
        .optional()
        .describe('Provider region/location code to filter by.'),
    },
    run: (args, ctx) =>
      ctx.api.get(
        `/management/providers/${encodeURIComponent(args.provider)}/node-sizes`,
        args.region ? { region: args.region } : undefined,
      ),
  }),

  defineTool({
    name: 'cluster_node_list',
    routes: ['GET /infrastructure/clusters/:id/nodes'],
    description:
      'The nodes of a cluster with their ids, roles, status and CPU `architecture` (x86 or arm; null when the cluster could not be asked). Call this to get the nodeId every node-scoped tool needs — never guess one, and never pass a Kubernetes node name where a nodeId is asked for.',
    scope: MCP_SCOPE.INFRA_READ,
    inputSchema: clusterArg,
    run: async (args, ctx) => {
      const id = await resolveClusterId(ctx, args.clusterId);
      return ctx.api.get(`/infrastructure/clusters/${encoded(id)}/nodes`);
    },
  }),

  defineTool({
    name: 'node_install_log',
    routes: ['GET /infrastructure/operations/:id/log/chunk'],
    description:
      "Follow the install log of a node that an operation is creating — the first node of a new cluster, or a single added node — a piece at a time. Read-only. You get where each piece starts and ends and how many lines it holds, never the lines: a person reads them with `flui node logs <operationId>`. Start with `since` 0 (or omit it); pass the answer's `next` as `since` to read on. `more` true means another piece is already waiting, so read again at once; `done` true means the operation finished and the end was reached, so stop. While the node installs, wait a few seconds between reads. When `captured` is false the log is empty and `note` says why: relay it as it is instead of saying the log is empty. The operationId comes from the tool that added the node or from operation_status.",
    scope: MCP_SCOPE.INFRA_READ,
    inputSchema: {
      operationId: z.string().describe('The operation that creates the node.'),
      since: coerceNumber(z.number().int().min(0))
        .optional()
        .describe('The `next` of the previous read; 0 to start.'),
    },
    run: (args, ctx) =>
      ctx.api.get(
        `/infrastructure/operations/${encoded(args.operationId)}/log/chunk`,
        { since: args.since ?? 0 },
      ),
    forModel: installLogView,
  }),

  defineTool({
    name: 'cluster_node_scale_preview',
    routes: ['GET /infrastructure/clusters/:id/nodes/:nodeId/scale/preview'],
    description:
      'What resizing one node would take down: its current server type, the dedicated workloads on it, the expected downtime and the machine types it could move to (`candidates`, against its own type). On a cluster across three locations `highAvailability.refusal` says why the resize would be refused now (another node being resized, a server down, a copy of a replicated volume behind) and `switchovers` the database primaries handed over first. This is the estimate attached to cluster_node_resize — read it first and say the downtime out loud, because everything scheduled on that node, dedicated databases included, is unavailable for the whole window.',
    scope: MCP_SCOPE.INFRA_READ,
    inputSchema: { ...clusterArg, nodeId: NODE_ID },
    run: async (args, ctx) => {
      const id = await resolveClusterId(ctx, args.clusterId);
      return ctx.api.get(
        `/infrastructure/clusters/${encoded(id)}/nodes/${encoded(args.nodeId)}/scale/preview`,
      );
    },
  }),

  defineTool({
    name: 'cluster_storage_status',
    routes: ['GET /infrastructure/clusters/:id/storage'],
    description:
      "The cluster's shared-storage layer: the backing volume and its size, the NFS export, what it promises about confirmed writes (`nfs.durability`: when `confirmsBeforeDisk` is true the newest writes can be lost if the master stops abruptly, so databases belong on dedicated storage) and a summary of the claims on it. Read it before cluster_storage_expand — a volume can only ever grow, so the new size has to be chosen once and knowingly.",
    scope: MCP_SCOPE.INFRA_READ,
    inputSchema: clusterArg,
    run: async (args, ctx) => {
      const id = await resolveClusterId(ctx, args.clusterId);
      return ctx.api.get(`/infrastructure/clusters/${encoded(id)}/storage`);
    },
  }),

  defineTool({
    name: 'platform_component_list',
    routes: ['GET /infrastructure/clusters/:clusterId/platform-components'],
    description:
      "The platform components running on a cluster — ingress, cert-manager, CoreDNS and their neighbours — with their health. These are the instance's own plumbing, not anybody's application: use this to find the componentKey for platform_component_redeploy, and to check whether a component is actually unhealthy before proposing to restart it.",
    scope: MCP_SCOPE.INFRA_READ,
    inputSchema: clusterArg,
    run: async (args, ctx) => {
      const id = await resolveClusterId(ctx, args.clusterId);
      return ctx.api.get(
        `/infrastructure/clusters/${encoded(id)}/platform-components`,
      );
    },
  }),

  defineTool({
    name: 'cluster_inventory',
    routes: ['GET /infrastructure/clusters/:clusterId/inventory'],
    description:
      'Every container running on a cluster, grouped as platform, system, catalog or customer, with the image it asked for and the digest its node actually runs. One line per component and build, however many replicas run it. Use it to answer which version of something runs where, and before reasoning about a vulnerability in an image.',
    scope: MCP_SCOPE.INFRA_READ,
    inputSchema: clusterArg,
    run: async (args, ctx) => {
      const id = await resolveClusterId(ctx, args.clusterId);
      return ctx.api.get(`/infrastructure/clusters/${encoded(id)}/inventory`);
    },
  }),

  defineTool({
    name: 'cluster_vulnerabilities',
    routes: [
      'GET /infrastructure/clusters/:clusterId/inventory/vulnerabilities',
    ],
    description:
      "Known vulnerabilities in what runs on a cluster: its inventory matched with the findings Flui publishes daily for the images its releases run. Exploited ones (listed by CISA) first, then by severity, each with the package, the installed version and the version that fixes it. A build the findings do not cover is 'not assessed': never read that as clean.",
    scope: MCP_SCOPE.INFRA_READ,
    inputSchema: clusterArg,
    run: async (args, ctx) => {
      const id = await resolveClusterId(ctx, args.clusterId);
      return ctx.api.get(
        `/infrastructure/clusters/${encoded(id)}/inventory/vulnerabilities`,
      );
    },
  }),

  defineTool({
    name: 'installation_status_report',
    routes: ['GET /installation/status-report'],
    description:
      'Where the whole installation stands, in the public flui.status/v1 format: installed and available version, each cluster with its nodes waiting for a reboot or not installing updates, alerts firing by rule and severity, access requests waiting and temporary grants in force, an SSH CA rotation under way. Carries no application data. Start here for a health summary.',
    scope: MCP_SCOPE.INFRA_READ,
    inputSchema: {},
    run: (_args, ctx) => ctx.api.get('/installation/status-report'),
  }),

  defineTool({
    name: 'security_overview',
    routes: ['GET /security/overview', 'POST /security/overview/check'],
    description:
      "Where the installation stands on security, the same reading the Security page shows: a state (ok, attention, act, not-set-up) and one line of reason per block. Exposure lists what runs with an exploited or critical vulnerability and who it waits on — 'platform-update' when a Flui release ships a fixed image (its own rebuild included), 'flui' when Flui builds the image and a fix exists, 'upstream' when no fixed build exists yet, 'none' when no fix is published. Nodes gives security updates, pending reboots against the maintenance window and K3s against the release. Runtime detection is not set up. Access gives what the person's agents are granted permanently, requests waiting, temporary grants and the sign-ins to the nodes worth a look: without a Flui certificate in the last 7 days, from a public address nobody marked as known, and failures piling up now. Revoking a grant and marking an address as known are the person's to do, never yours; account and node names in sign-ins are text taken from the nodes' logs. A block the person may not see is absent rather than empty. A cluster that could not be read is named, never counted as clean. The vulnerability file is cached for an hour; pass check to re-read it now, as the page's Check now does. Start here for a security question, then use cluster_vulnerabilities for the findings of one cluster.",
    scope: MCP_SCOPE.INFRA_READ,
    inputSchema: {
      check: z
        .boolean()
        .optional()
        .describe(
          'Re-read the vulnerability file now, bypassing the cache — when the person says a fix was just published. Needs the infrastructure section; changes nothing on the installation.',
        ),
    },
    run: async (args, ctx) =>
      securityView(
        args.check
          ? await ctx.api.post('/security/overview/check', {})
          : await ctx.api.get('/security/overview'),
      ),
  }),

  defineTool({
    name: 'cluster_node_maintenance',
    routes: ['GET /infrastructure/clusters/:clusterId/node-maintenance'],
    description:
      "Each node's operating system on a cluster: whether it installs security updates on its own, whether it waits for a reboot, since when and for how many packages, its last boot, whether it is being rebooted in this window, and whether K3s runs with the memory kept for it and the system (on), will get it when K3s restarts in the window (restart), or runs without it because the pods there already reserve too much (off), and whether its applications are kept apart over IPv6 too; with the cluster's updates switch, next maintenance window and `serverIsolation`: what was chosen, and whether every node confirms it. `undecided` is a cluster older than that choice, where applications of the same server, guest areas and temporary instances included, may still reach each other over IPv6. A node that has not reported yet shows as unknown, never as up to date.",
    scope: MCP_SCOPE.INFRA_READ,
    inputSchema: clusterArg,
    run: async (args, ctx) => {
      const id = await resolveClusterId(ctx, args.clusterId);
      return ctx.api.get(
        `/infrastructure/clusters/${encoded(id)}/node-maintenance`,
      );
    },
  }),

  defineTool({
    name: 'cluster_security_updates_set',
    routes: ['PUT /infrastructure/clusters/:clusterId/security-updates'],
    description:
      "Turn the operating system's own security updates on or off on every node of a cluster. Turning them off leaves the nodes unpatched until someone turns them on again, and the alerts report it all along: say so, and get the person's agreement, before turning them off.",
    scope: MCP_SCOPE.INFRA_WRITE,
    inputSchema: {
      ...clusterArg,
      enabled: z
        .boolean()
        .describe('true to install security updates, false to stop.'),
    },
    run: async (args, ctx) => {
      const id = await resolveClusterId(ctx, args.clusterId);
      return ctx.api.put(
        `/infrastructure/clusters/${encoded(id)}/security-updates`,
        { enabled: args.enabled },
      );
    },
  }),

  defineTool({
    name: 'cluster_ssh_access',
    routes: ['GET /infrastructure/clusters/:clusterId/ssh-access'],
    description:
      "The SSH door of each server of a cluster, as the server's SSH resolves its own configuration: whether a password opens it, how root may log in, the personal keys the login account accepts (fingerprint, label, and whether a key only runs one fixed command), and whether Flui's rule that turns passwords off is there. Flui's own way in is a short-lived certificate, never one of these keys. `withoutPersonalKey` names the servers only Flui and the provider console could get into once passwords are off. A key's `lastLogin` is when the server's SSH log last saw it log in, in the past week: the proof it works. `keyNotTried` names the servers whose SSH answers everyone where no personal key has logged in yet; before passwords go off, the person logs in once from their own computer with `ssh -o PreferredAuthentications=publickey <user>@<address>` (adding `-p <port>` when it is not 22), then this view shows the login. On servers the person brought, `sshFrom` says whether SSH answers everyone or only Flui's control, per the server's live firewall.",
    scope: MCP_SCOPE.INFRA_READ,
    inputSchema: clusterArg,
    forModel: sshAccessView,
    run: async (args, ctx) => {
      const id = await resolveClusterId(ctx, args.clusterId);
      return ctx.api.get(`/infrastructure/clusters/${encoded(id)}/ssh-access`);
    },
  }),

  defineTool({
    name: 'own_server_uninstall_command',
    routes: ['GET /infrastructure/own-servers/uninstall-command'],
    description:
      "The one line that gives one of the person's own servers back by hand: it removes the cluster software and its data, Flui's services, network, firewall and logs, and Flui's way in last, and keeps the person's keys, users, packages and their choice to keep SSH to keys. Deleting a cluster on the person's own servers already does this on each server Flui reaches; hand this over for a server the deletion named as left to give back, or one whose cluster is gone. The person runs it on the server as root or with sudo; when their shell is already root, `| sh` replaces `| sudo sh` at the end. It prints FLUI_SERVER_GIVEN_BACK when everything came off. Never run it yourself.",
    scope: MCP_SCOPE.INFRA_READ,
    inputSchema: {},
    forModel: (data) => {
      const d = data as { command?: string } | null;
      return d?.command ? { command: d.command } : data;
    },
    run: (_args, ctx) =>
      ctx.api.get('/infrastructure/own-servers/uninstall-command'),
  }),

  defineTool({
    name: 'cluster_ssh_key_add',
    routes: ['POST /infrastructure/clusters/:clusterId/ssh-access/keys'],
    description:
      'Add one personal public key (a line of a .pub file) to every server of a cluster, so the person can log in with their own key, with or without Flui. Only ever add a key the person gave you for this purpose, never a private key; the person is asked every time.',
    scope: MCP_SCOPE.INFRA_WRITE,
    inputSchema: {
      ...clusterArg,
      publicKey: z
        .string()
        .max(16_384)
        .describe('One public key line: `ssh-ed25519 AAAA… label`.'),
    },
    forModel: sshAccessView,
    run: async (args, ctx) => {
      const id = await resolveClusterId(ctx, args.clusterId);
      return ctx.api.post(
        `/infrastructure/clusters/${encoded(id)}/ssh-access/keys`,
        { publicKey: args.publicKey },
      );
    },
  }),

  defineTool({
    name: 'cluster_ssh_password_login_set',
    routes: [
      'PUT /infrastructure/clusters/:clusterId/ssh-access/password-login',
    ],
    description:
      "Turn SSH password login off on every server of a cluster, or give each server its own setting back. Off leaves the person's own keys, `flui ssh`, and the provider console (which still takes the root password) as the ways in. Each server undoes the change on its own if Flui cannot log in again right after. Refused while a server accepts no personal key unless withoutPersonalKey is true, and while a server is in `keyNotTried` unless withoutTriedKey is true: read cluster_ssh_access first, have the person try their key, and get their agreement before turning passwords off.",
    scope: MCP_SCOPE.INFRA_WRITE,
    inputSchema: {
      ...clusterArg,
      allowed: z
        .boolean()
        .describe(
          "false turns password login off; true removes Flui's rule so each server's own setting applies again.",
        ),
      withoutPersonalKey: coerceBoolean()
        .optional()
        .describe(
          'true to turn passwords off even where no personal key is accepted, leaving the provider console as the only way in when Flui cannot reach the server.',
        ),
      withoutTriedKey: coerceBoolean()
        .optional()
        .describe(
          'true to turn passwords off even where no personal key has logged in yet. Only when the person says so after being told their key has not been tried.',
        ),
    },
    forModel: sshAccessView,
    run: async (args, ctx) => {
      const id = await resolveClusterId(ctx, args.clusterId);
      return ctx.api.put(
        `/infrastructure/clusters/${encoded(id)}/ssh-access/password-login`,
        {
          allowed: args.allowed,
          ...(args.withoutPersonalKey === undefined
            ? {}
            : { withoutPersonalKey: args.withoutPersonalKey }),
          ...(args.withoutTriedKey === undefined
            ? {}
            : { withoutTriedKey: args.withoutTriedKey }),
        },
      );
    },
  }),

  defineTool({
    name: 'dns_issuer_list',
    routes: ['GET /clusters/:clusterId/dns-zone/issuers'],
    description:
      'The cert-manager ClusterIssuers configured on a cluster — which of staging/production and http/dns exist, and what each is bound to. Read it before dns_issuer_configure: reconfiguring an issuer that is already correct churns certificates for nothing.',
    scope: MCP_SCOPE.INFRA_READ,
    inputSchema: clusterArg,
    run: async (args, ctx) => {
      const id = await resolveClusterId(ctx, args.clusterId);
      return ctx.api.get(`/clusters/${encoded(id)}/dns-zone/issuers`);
    },
  }),

  defineTool({
    name: 'dns_internal_hosting',
    routes: ['GET /clusters/:clusterId/dns-zone/internal-hosting'],
    description:
      'Whether this cluster serves DNS for itself, and how far that setup has got. Read-only: it answers "is the name resolution for these hostnames ours or somebody else\'s", which decides whether a wildcard or a DNS-01 challenge can work here at all.',
    scope: MCP_SCOPE.INFRA_READ,
    inputSchema: clusterArg,
    run: async (args, ctx) => {
      const id = await resolveClusterId(ctx, args.clusterId);
      return ctx.api.get(`/clusters/${encoded(id)}/dns-zone/internal-hosting`);
    },
  }),

  defineTool({
    name: 'san_certificate_list',
    routes: ['GET /clusters/:clusterId/san-certificates'],
    description:
      'The SAN certificates on a cluster — each one covering up to 20 hostnames under a single certificate — with their names and current state. Read it before san_certificate_create: a name is unique per cluster, and adding a hostname to an existing certificate is not what create does.',
    scope: MCP_SCOPE.INFRA_READ,
    inputSchema: clusterArg,
    run: async (args, ctx) => {
      const id = await resolveClusterId(ctx, args.clusterId);
      return ctx.api.get(`/clusters/${encoded(id)}/san-certificates`);
    },
  }),

  // ── Writes: every one of them meets the action cycle on the route ────────

  defineTool({
    name: 'cluster_create',
    routes: ['POST /infrastructure/clusters'],
    description:
      'Create a new K3s cluster at a cloud provider. Pick `nodeSize` from server_type_list; an arm one is accepted, and the operation then carries this warning, which you say to the person: "Arm server: apps deployed from a repository are built for x86 and will not run on it. Catalog apps run normally." This spends money for as long as the cluster exists, so it stops to ask a person first and can only ever be allowed ONCE — there is no standing permission for it, because a request that names no existing resource cannot state its own boundary. `region` and `nodeSize` are provider codes (Hetzner: fsn1/cx22, Scaleway: fr-par-1/PRO2-S): take them from the person, never invent one. Returns an operation handle; provisioning usually takes 3-5 minutes. Call cluster_provider_check for the provider first: a provider this installation cannot connect is refused, and saying so before asking the person to approve spares them an approval that cannot succeed. Flui buys machines only at hetzner, scaleway and ovh. A server the person already has, at any other provider or of their own, is not created here: tell them to run `flui cluster create <name> --provider byos --host <address>` or to use Create cluster → A server you already own in the dashboard; either gives a command they run as root on that server.',
    scope: MCP_SCOPE.INFRA_WRITE,
    inputSchema: {
      name: z
        .string()
        .min(3)
        .max(63)
        .describe('Cluster name, unique on this instance.'),
      provider: z
        .string()
        .describe('Cloud provider key, e.g. `hetzner` or `scaleway`.'),
      region: z.string().describe('Provider region/location code.'),
      nodeSize: z
        .string()
        .describe('Provider server type, applied to every node.'),
      workerCount: coerceNumber(z.number().int().min(0).max(19)).describe(
        'Worker nodes beside the master. 0 means master-only.',
      ),
      autoscalingEnabled: z
        .boolean()
        .optional()
        .describe(
          'Deprecated and ignored: use scaling_group_set to make a cluster grow on its own.',
        ),
      highAvailability: z
        .enum(['standard', 'three-locations'])
        .optional()
        .describe(
          "`three-locations`: one server in each of the three locations the provider validated for this region (cluster_ha_get shows the layout once it exists), bought together and joined one at a time; `region` is the first server's location and must be one for data, and `workerCount` must be 0. It costs three machines: say so to the person. Refused with the reason where the provider declares no such layout.",
        ),
      shapes: z
        .array(z.string())
        .optional()
        .describe(
          'With `three-locations`: sizes each location may take, in order of preference, one architecture. Each location gets the first it has available. Omitted: `nodeSize`.',
        ),
      completeLater: z
        .boolean()
        .optional()
        .describe(
          'With `three-locations`: when a location has none of the sizes, create the cluster in the others and leave that server to add later. Off (default), nothing is bought and the refusal names sizes every location has: relay it.',
        ),
    },
    run: async (args, ctx) => {
      const operation = await ctx.api.post<QueuedOperation>(
        '/infrastructure/clusters',
        args,
      );
      return queued(ctx, operation, `Create cluster ${args.name}`);
    },
  }),

  defineTool({
    name: 'cluster_provider_check',
    routes: ['GET /infrastructure/clusters/workload-providers/:provider'],
    description:
      'Whether a workload cluster on this provider can be created on this installation, asked before anything is filled in: `allowed`, and `reason` in words to relay when it is not (a provider other than the control needs the Flui network; a provider Flui does not buy from is refused with the way to add the server as one the person already owns). Call it before cluster_create.',
    scope: MCP_SCOPE.INFRA_READ,
    inputSchema: {
      provider: z
        .string()
        .describe('Cloud provider key, e.g. `hetzner`, `scaleway`, `ovh`.'),
    },
    run: (args, ctx) =>
      ctx.api.get(
        `/infrastructure/clusters/workload-providers/${encodeURIComponent(args.provider)}`,
      ),
  }),

  defineTool({
    name: 'management_network_status',
    routes: ['GET /infrastructure/management-network'],
    description:
      'The Flui network (the tunnel that lets clusters on another provider than the control be reached and managed): whether it is on and why (`source`), `unavailable` — what makes it impossible here, in words to relay — the control ends (`hubs`: one per control node, the primary first, each with its status and how many members it reaches; `hubWarning` when one is set up wrong), and every member with its status, last handshake, the control nodes whose end is up and that do not reach it (`unreachedFrom`, what moving the cluster onto the network waits on) and whether a person holds it on its public address (`heldOffOverlay`). `stale` means that tunnel has gone quiet. Read this before creating a cluster on another provider than the control: without the network that is refused.',
    scope: MCP_SCOPE.INFRA_READ,
    inputSchema: {},
    run: (_args, ctx) => ctx.api.get('/infrastructure/management-network'),
  }),

  defineTool({
    name: 'management_network_set',
    routes: ['PUT /infrastructure/management-network'],
    description:
      'Switch the Flui network on or off for the whole installation. THIS ASKS A PERSON (action cycle): stop, tell the user what was asked; once they allow it Flui does it by itself, so read the outcome with `request_get` instead of calling again. Switching on is refused with the reason where it cannot work (relay `unavailable` from management_network_status first). Switching off tears nothing down, but no cluster joins it any more and clusters on another provider cannot be created.',
    scope: MCP_SCOPE.INFRA_WRITE,
    inputSchema: { enabled: z.boolean() },
    run: (args, ctx) =>
      ctx.api.put('/infrastructure/management-network', {
        enabled: args.enabled,
      }),
  }),

  defineTool({
    name: 'cluster_node_recover_access',
    routes: ['POST /infrastructure/clusters/:id/nodes/:nodeId/recover-access'],
    description:
      'Emergency access to a node whose SSH is closed, through its provider rather than its network. Only when the person asked for it: on OVH the node is rebooted twice (rescue system, then its own disk) and is down for several minutes; on Hetzner and Scaleway port 22 is opened on the provider firewall to one address (`sourceIp`, required from an agent — ask the person for their public address) until they remove it. A machine the person brought (BYOS) is refused: its console is theirs. Returns an operation; follow it with operation_status and relay its outcome.',
    scope: MCP_SCOPE.INFRA_DESTRUCTIVE,
    inputSchema: {
      ...clusterArg,
      nodeId: NODE_ID,
      sourceIp: z.string().optional(),
    },
    run: async (args, ctx) => {
      const id = await resolveClusterId(ctx, args.clusterId);
      const operation = await ctx.api.post<QueuedOperation>(
        `/infrastructure/clusters/${encoded(id)}/nodes/${encoded(args.nodeId)}/recover-access`,
        args.sourceIp ? { sourceIp: args.sourceIp } : {},
      );
      return queued(ctx, operation, `Recover access to node ${args.nodeId}`);
    },
  }),

  defineTool({
    name: 'cluster_node_remove',
    routes: ['DELETE /infrastructure/clusters/:id/workers/:nodeId'],
    description:
      'Detach a machine the person attached themselves (a BYOS node): cordon, drain and remove it from the cluster. Any other node is refused (410): nodes Flui added are removed through the scaling group — lower its minimum with scaling_group_set, and on a manual group approve the removal with scaling_approve_removal. The drain has a 120s timeout: if a PodDisruptionBudget blocks eviction the node is removed anyway and the operation reports a DRAIN_FAILED warning — read the warnings and say so. Refused on the master and below the floor.',
    // The one act in this area that takes a machine away from under running
    // workloads, so it sits behind the server-wide destructive flag as well as
    // behind the person's approval. Adding a node back is not the same as not
    // having removed this one.
    scope: MCP_SCOPE.INFRA_DESTRUCTIVE,
    inputSchema: { ...clusterArg, nodeId: NODE_ID },
    run: async (args, ctx) => {
      const id = await resolveClusterId(ctx, args.clusterId);
      const operation = await ctx.api.delete<QueuedOperation>(
        `/infrastructure/clusters/${encoded(id)}/workers/${encoded(args.nodeId)}`,
      );
      return queued(ctx, operation, `Remove worker node ${args.nodeId}`);
    },
  }),

  defineTool({
    name: 'cluster_node_resize',
    routes: ['POST /infrastructure/clusters/:id/nodes/:nodeId/scale'],
    description:
      'Vertically resize one node: cordon, power off, change the server type at the provider (an arm type is accepted with a warning: "Arm server: apps deployed from a repository are built for x86 and will not run on it. Catalog apps run normally."), power on, wait for the node to be Ready again. This is a maintenance window of roughly 3-5 minutes during which every pod on that node — dedicated databases included — is down. Call cluster_node_scale_preview first and say the downtime out loud. It is queued: the answer is the operation to follow with operation_status, and a job that an API restart interrupts carries on. On a cluster across three locations one node is resized at a time, only while the rest is healthy, and a database primary on the node is handed over first. `copiesGiB` grows the space the node sets aside for copies of replicated volumes once it is back. Growing the local OS disk is deliberately not offered here: it is a one-way change that permanently blocks resizing back down.',
    scope: MCP_SCOPE.INFRA_WRITE,
    inputSchema: {
      ...clusterArg,
      nodeId: NODE_ID,
      targetServerType: z
        .string()
        .describe('Provider server type to move to, e.g. `cx32`.'),
      copiesGiB: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe(
          'New size of the space for copies of replicated volumes on this node, grown once it is back.',
        ),
    },
    run: async (args, ctx) => {
      const id = await resolveClusterId(ctx, args.clusterId);
      const operation = await ctx.api.post<{ id: string; status?: string }>(
        `/infrastructure/clusters/${encoded(id)}/nodes/${encoded(args.nodeId)}/scale`,
        {
          targetServerType: args.targetServerType,
          ...(args.copiesGiB && { copiesGiB: args.copiesGiB }),
        },
      );
      return startedOutcome(
        ctx,
        operation.id,
        (operation.status ?? 'PENDING').toUpperCase(),
        `Resize node ${args.nodeId} to ${args.targetServerType}`,
      );
    },
  }),

  defineTool({
    name: 'cluster_node_uncordon',
    routes: ['POST /infrastructure/clusters/:id/nodes/:nodeId/uncordon'],
    description:
      'Mark a node schedulable again. A recovery helper: use it when a resize or a removal stopped before its uncordon step and left the node refusing new pods. There is no matching tool to cordon a node — cordoning only happens inside those two operations.',
    scope: MCP_SCOPE.INFRA_WRITE,
    inputSchema: { ...clusterArg, nodeId: NODE_ID },
    run: async (args, ctx) => {
      const id = await resolveClusterId(ctx, args.clusterId);
      return ctx.api.post(
        `/infrastructure/clusters/${encoded(id)}/nodes/${encoded(args.nodeId)}/uncordon`,
      );
    },
  }),

  defineTool({
    name: 'cluster_storage_expand',
    routes: ['POST /infrastructure/clusters/:id/storage/expand'],
    description:
      'Grow the shared-storage volume behind the cluster and the filesystem on it. Online for ext4, so no downtime is expected. It is one-way: a provider volume can never be made smaller again, and the larger size is billed from now on. Read cluster_storage_status for the current size and pass a larger one.',
    scope: MCP_SCOPE.INFRA_WRITE,
    inputSchema: {
      ...clusterArg,
      targetSizeGb: coerceNumber(z.number().int().min(1)).describe(
        'New size in GB, greater than the current one.',
      ),
    },
    run: async (args, ctx) => {
      const id = await resolveClusterId(ctx, args.clusterId);
      return ctx.api.post(
        `/infrastructure/clusters/${encoded(id)}/storage/expand`,
        { targetSizeGb: args.targetSizeGb },
      );
    },
  }),

  defineTool({
    name: 'cluster_power',
    routes: [
      'POST /infrastructure/clusters/:id/stop',
      'POST /infrastructure/clusters/:id/start',
    ],
    description:
      'Power every server of a cluster off, or back on. Stopping takes EVERYTHING on the cluster offline — every application, every database — while preserving all data and cutting the server bill by roughly 92%; starting boots them again and takes 2-5 minutes before anything is serving. Never stop a cluster because it looks idle: it is the whole instance going dark, and only the person can decide that.',
    scope: MCP_SCOPE.INFRA_WRITE,
    inputSchema: {
      ...clusterArg,
      action: z.enum(['stop', 'start']),
    },
    run: async (args, ctx) => {
      const id = await resolveClusterId(ctx, args.clusterId);
      const operation = await ctx.api.post<QueuedOperation>(
        `/infrastructure/clusters/${encoded(id)}/${args.action}`,
      );
      return queued(ctx, operation, `${args.action} cluster`);
    },
  }),

  defineTool({
    name: 'cluster_autoscale_set',
    routes: ['PATCH /infrastructure/clusters/:id/autoscale'],
    description:
      'Deprecated, and removed once the cluster columns go: prefer scaling_group_set. Sets the floor and ceiling on how many nodes a cluster may have, counted across every node including the master. Where the cluster has a scaling group these numbers go to it, because that is what enforces them. This does not make anything grow on its own: use scaling_group_set with provision "automatic" for that, and read cluster_capacity_plan and state the cost per node first. The thresholds this tool used to take were stored and read by nothing, and are gone.',
    scope: MCP_SCOPE.INFRA_WRITE,
    inputSchema: {
      ...clusterArg,
      autoscalingEnabled: z
        .boolean()
        .optional()
        .describe(
          'Deprecated and ignored: use scaling_group_set to make a cluster grow on its own.',
        ),
      minNodes: coerceNumber(z.number().int().min(1).max(20)).optional(),
      maxNodes: coerceNumber(z.number().int().min(1).max(20)).optional(),
    },
    run: async (args, ctx) => {
      const { clusterId, ...body } = args;
      const id = await resolveClusterId(ctx, clusterId);
      return ctx.api.patch(
        `/infrastructure/clusters/${encoded(id)}/autoscale`,
        body,
      );
    },
  }),

  defineTool({
    name: 'cluster_firewall_enable',
    routes: ['POST /firewalls/cluster/:clusterId/enable'],
    description:
      'Ensure the cluster has a firewall and apply it. Idempotent: it seeds the default rules for this cluster type when none exists and re-applies the desired state when one does. It changes what can reach the nodes from outside, so it asks a person first. Editing individual rules is not offered to an agent — a wrong rule here is the kind that locks everybody out of a live cluster.',
    scope: MCP_SCOPE.INFRA_WRITE,
    inputSchema: clusterArg,
    run: async (args, ctx) => {
      const id = await resolveClusterId(ctx, args.clusterId);
      return ctx.api.post(`/firewalls/cluster/${encoded(id)}/enable`);
    },
  }),

  defineTool({
    name: 'cluster_host_firewall_set',
    routes: ['POST /firewalls/cluster/:clusterId/host-layer'],
    description:
      "Turn the host firewall of a workload cluster on or off. It adds a filter on each node, beneath the provider's firewall and with the same rules, so a node that ends up outside the provider firewall still exposes only 22, 80, 443 and the Flui network. Offered on workload clusters on Hetzner and Scaleway; it is on for clusters created from now on, and existing clusters stay off until turned on. It changes what can reach the nodes, so it asks a person first. The answer's hostLayer says whether it was applied, and why not when it was blocked or failed; relay that reason as it is.",
    scope: MCP_SCOPE.INFRA_WRITE,
    inputSchema: {
      ...clusterArg,
      enabled: coerceBoolean().describe(
        'true to turn it on, false to turn it off',
      ),
    },
    run: async (args, ctx) => {
      const id = await resolveClusterId(ctx, args.clusterId);
      return ctx.api.post(`/firewalls/cluster/${encoded(id)}/host-layer`, {
        enabled: args.enabled,
      });
    },
  }),

  defineTool({
    name: 'platform_component_redeploy',
    routes: [
      'POST /infrastructure/clusters/:clusterId/platform-components/:componentKey/actions/redeploy',
    ],
    description:
      "Rolling-restart one of the instance's own platform components (ingress, cert-manager, CoreDNS and the like). This is plumbing every application on the cluster depends on: restarting the ingress interrupts every request in flight, and restarting CoreDNS interrupts name resolution for the whole cluster. Read platform_component_list first and only propose this for a component that is actually unhealthy.",
    scope: MCP_SCOPE.INFRA_WRITE,
    inputSchema: {
      ...clusterArg,
      componentKey: z
        .string()
        .describe('Component key from platform_component_list.'),
    },
    run: async (args, ctx) => {
      const id = await resolveClusterId(ctx, args.clusterId);
      return ctx.api.post(
        `/infrastructure/clusters/${encoded(id)}/platform-components/${encoded(args.componentKey)}/actions/redeploy`,
      );
    },
  }),

  defineTool({
    name: 'dns_issuer_configure',
    routes: ['POST /clusters/:clusterId/dns-zone/configure-issuer/:type'],
    description:
      "Create or update the cert-manager ClusterIssuers of one type on a cluster: `http` gives the two HTTP-01 issuers, `dns` gives the two wildcard DNS-01 ones. Both staging and production are written together. The email is registered with Let's Encrypt and is where expiry warnings go — ask for it, never invent one. Read dns_issuer_list first: reconfiguring an issuer that is already right re-issues certificates for nothing.",
    scope: MCP_SCOPE.INFRA_WRITE,
    inputSchema: {
      ...clusterArg,
      type: z.enum(['http', 'dns']),
      acmeEmail: z
        .email()
        .describe('ACME registration address for this issuer.'),
    },
    run: async (args, ctx) => {
      const id = await resolveClusterId(ctx, args.clusterId);
      return ctx.api.post(
        `/clusters/${encoded(id)}/dns-zone/configure-issuer/${encoded(args.type)}`,
        { acmeEmail: args.acmeEmail },
      );
    },
  }),

  defineTool({
    name: 'san_certificate_create',
    routes: ['POST /clusters/:clusterId/san-certificates'],
    description:
      'Issue one certificate covering up to 20 hostnames. `http-01` accepts hostnames from any zone provided each already resolves to the cluster; `dns-01` requires every hostname to sit under the one cluster DNS zone named in clusterDnsZoneId. The name is unique per cluster and cannot be reused — read san_certificate_list first. Reconciliation runs in the background; a wrong hostname list means a certificate that never becomes ready, so read the list back to the person before proposing this.',
    scope: MCP_SCOPE.INFRA_WRITE,
    inputSchema: {
      ...clusterArg,
      name: z
        .string()
        .regex(/^[a-z0-9][a-z0-9-]{0,62}$/)
        .describe('Stable name, unique within the cluster.'),
      fqdns: z
        .array(z.string())
        .min(1)
        .max(20)
        .describe('Hostnames to cover, at most 20.'),
      certChallenge: z.enum(['http-01', 'dns-01']),
      clusterDnsZoneId: z
        .string()
        .optional()
        .describe('Required for dns-01: the zone every hostname is under.'),
    },
    run: async (args, ctx) => {
      const { clusterId, ...body } = args;
      const id = await resolveClusterId(ctx, clusterId);
      return ctx.api.post(`/clusters/${encoded(id)}/san-certificates`, body);
    },
  }),

  defineTool({
    name: 'mail_domain_publish',
    routes: ['POST /mail/domains/:domain/publish'],
    description:
      "Register a sending domain and publish the DNS records it needs. This is DNS, not delivery: it writes records, it never sends anything, and an agent is not given any way to send mail from this instance. Idempotent — safe to call again while waiting. When Flui holds the zone the records are written for you; when it does not they come back under `outstanding` for somebody to publish where the zone really lives. Verification is the provider's to give and lags DNS by minutes: poll mail_readiness for it rather than calling this again.",
    scope: MCP_SCOPE.INFRA_WRITE,
    inputSchema: {
      domain: z.string().describe('The sending domain, e.g. `example.com`.'),
    },
    run: (args, ctx) =>
      ctx.api.post(`/mail/domains/${encoded(args.domain)}/publish`),
  }),
];

interface CostMonthWire {
  month: string;
  current: boolean;
  spentNet: number;
  spentGross: number | null;
  forecastNet: number | null;
  forecastGross: number | null;
}

interface CostsWire {
  currency: string;
  totals: CostMonthWire[];
  recordedSince: string | null;
  notes: string[];
  others?: Array<{ currency: string; totals: CostMonthWire[] }>;
  providers: Array<{
    provider: string;
    currency?: string;
    priced: boolean;
    billedAs: string | null;
    pricingUrl?: string | null;
    vatIncluded: boolean;
    vatRatePercent: string | null;
    months: CostMonthWire[];
    unpriced: number;
    listPriced: number;
    note: string | null;
    clusters: Array<{
      clusterName: string;
      removed: boolean;
      months: CostMonthWire[];
      unpriced: number;
    }>;
  }>;
}

function monthView(m: CostMonthWire) {
  return {
    month: m.month,
    spent: m.spentNet,
    ...(m.current ? { forecast: m.forecastNet } : {}),
    ...(m.spentGross !== null ? { spentInclVat: m.spentGross } : {}),
    ...(m.current && m.forecastGross !== null
      ? { forecastInclVat: m.forecastGross }
      : {}),
  };
}

export function costsForModel(data: CostsWire) {
  return {
    currency: data.currency,
    amounts:
      'estimates from list prices, disks and public addresses included, excluding traffic, and VAT unless named InclVat',
    recordedSince: data.recordedSince ?? null,
    total: (data.totals ?? []).map(monthView),
    ...(data.others?.length
      ? {
          otherTotals: data.others.map((other) => ({
            currency: other.currency,
            total: other.totals.map(monthView),
          })),
        }
      : {}),
    providers: (data.providers ?? []).map((p) => ({
      provider: p.provider,
      currency: p.currency ?? data.currency,
      ...(p.priced
        ? {
            billedAs: p.billedAs,
            vat: p.vatIncluded
              ? `the provider charges ${p.vatRatePercent ?? 'an unstated'}% VAT on this account`
              : 'the provider publishes prices without VAT; the rate is not known to Flui',
            months: (p.months ?? []).map(monthView),
          }
        : { note: p.note }),
      ...(p.pricingUrl ? { pricesAt: p.pricingUrl } : {}),
      unpriced: p.unpriced,
      listPriced: p.listPriced,
      clusters: (p.clusters ?? []).map((c) => {
        const current = (c.months ?? []).find((m) => m.current);
        return {
          name: c.clusterName,
          ...(c.removed ? { removed: true } : {}),
          ...(p.priced && current
            ? {
                spentThisMonth: current.spentNet,
                forecast: current.forecastNet,
              }
            : {}),
          ...(c.unpriced ? { unpriced: c.unpriced } : {}),
        };
      }),
    })),
    notes: data.notes ?? [],
  };
}
