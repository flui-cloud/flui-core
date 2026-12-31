import { z } from 'zod';
import { CreateApplicationDto } from '../../applications/dto/create-application.dto';
import { DeployApplicationDto } from '../../applications/dto/deploy-application.dto';
import { DeployFromYamlDto } from '../../applications/dto/deploy-from-yaml.dto';
import { ApplicationCategory } from '../../applications/enums/application-category.enum';
import { ApplicationExposure } from '../../applications/enums/application-exposure.enum';
import { ApplicationKind } from '../../applications/enums/application-kind.enum';
import { ApplicationSourceType } from '../../applications/enums/application-source-type.enum';
import { ApplicationStatus } from '../../applications/enums/application-status.enum';
import { MCP_SCOPE } from '../constants/mcp-scopes';
import {
  enc,
  matchEnum,
  operationView,
  podDebugView,
  replicaStateView,
  runtimeView,
  urlForModel,
} from './application-views.util';
import {
  ALLOW_CONTROL_SERVER,
  coerceBoolean,
  coerceNumber,
  defineTool,
  REMOVAL_INPUT,
  removeApplication,
  resolveClusterId,
  serviceNames,
  startedOutcome,
  ToolDef,
} from './mcp-tool.util';
import { untrusted } from './untrusted-text';

const OPERATION_ERROR_MAX = 800;

/**
 * What a removal preview should read like to a model that is about to suggest a
 * removal: the sentence first, and an explicit "unknown" rather than a silent
 * empty list when the cluster could not be reached.
 */
function removalPreviewView(raw: unknown): unknown {
  const p = raw as {
    removes?: string;
    label?: string;
    applications?: { name?: string }[];
    volumes?: { name?: string; namespace?: string; sizeLabel?: string }[];
    totalLabel?: string;
    volumesKnown?: boolean;
    dataWarning?: string | null;
    note?: string;
    snapshotOffer?: {
      serviceName?: string;
      block?: string;
      installId?: string | null;
    }[];
    keptNote?: string | null;
    backupNote?: string | null;
    previewNote?: string | null;
  };
  const servicesRemoved = serviceNames(p.snapshotOffer);
  return {
    removes: p.removes,
    label: p.label,
    components: (p.applications ?? []).map((a) => a.name),
    storage: p.volumesKnown
      ? {
          total: p.totalLabel,
          volumes: (p.volumes ?? []).map(
            (v) => `${v.namespace}/${v.name} (${v.sizeLabel})`,
          ),
        }
      : 'unknown — the cluster could not be read, so do NOT tell the person no data will be lost',
    dataWarning:
      p.dataWarning ??
      (p.volumesKnown && !servicesRemoved.length
        ? 'This removal takes no persistent volume with it.'
        : null),
    servicesRemoved,
    services: (p.snapshotOffer ?? []).flatMap((s) => s.installId ?? []),
    keptNote: p.keptNote ?? undefined,
    backupNote: p.backupNote ?? undefined,
    previewNote: p.previewNote ?? undefined,
    note: p.note,
  };
}

/** Application read tools, plus gated deploy (write) and delete (destructive). */
export const APPLICATION_TOOLS: ToolDef[] = [
  defineTool({
    name: 'operation_status',
    summary:
      'Outcome of a background operation by operationId; pass applicationId when it belongs to an app.',
    routes: [
      'GET /infrastructure/operations/:id',
      'GET /applications/:id/operations',
    ],
    description:
      "Check the outcome of an async operation by its operationId (returned by install/uninstall/deploy/scale). Use this to confirm whether the work actually succeeded or failed before telling the user — these operations run in the background and the initial call only enqueues them. On failure the result carries the real error message and the corrective action. ALWAYS pass applicationId when the operation belongs to an application (the tool that started it hands it back): that is the reading route a non-administrator is allowed on. Without it the lookup falls back to the infrastructure route, which only an administrator, the operation's owner, or whoever runs the instance may read.",
    scope: MCP_SCOPE.APP_READ,
    inputSchema: {
      operationId: z.string(),
      applicationId: z.string().optional(),
    },
    // Two routes, and which one is used is not a detail: `GET
    // /applications/:id/operations` sits behind `AppAccessGuard`, so an operator
    // reads the operations of an application that is theirs; `GET
    // /infrastructure/operations/:id` sits behind the infrastructure section
    // and asks whose the operation is, which serves an administrator, an
    // operator, and a sandbox guest following their own install.
    // Neither route is widened here — the tool picks the one the caller can
    // actually pass.
    run: async (args, ctx) => {
      if (!args.applicationId) {
        return ctx.api.get(
          `/infrastructure/operations/${enc(args.operationId)}`,
        );
      }
      const page = await ctx.api.get<{
        items: Array<{ id?: string }>;
      }>(`/applications/${enc(args.applicationId)}/operations`, { limit: 100 });
      const op = page.items?.find((o) => o.id === args.operationId);
      if (!op) {
        throw new Error(
          `Operation ${args.operationId} is not among the recent operations of application ${args.applicationId}. Check the applicationId, or call this again without it if the operation is an infrastructure one.`,
        );
      }
      return op;
    },
    forModel: (data) => {
      const op = data as {
        id?: string;
        operationType?: string;
        status?: string;
        progress?: number;
        currentStepIndex?: number;
        totalSteps?: number;
        errorMessage?: string;
      };
      const terminal = op.status === 'COMPLETED' || op.status === 'FAILED';
      let note: string | undefined;
      if (op.status === 'FAILED') {
        note =
          'The operation failed for the reason in `error`. Tell the user that exact cause and what to do about it; do NOT retry the same action until the cause is resolved.';
      } else if (op.status !== 'COMPLETED') {
        note =
          'Still running — it is not finished yet. Tell the user it is provisioning and that they can ask you to check again; never claim it completed, and do not promise to notify them automatically.';
      }
      // Neither counter is reported unless it can be trusted: the model relays
      // both verbatim. The install and deploy processors write
      // `currentStepIndex` once and never again, so a completed install reads
      // `progress 100, step 0/8` and a completed deletion the mirror image. On
      // something finished, `status` and `done` are the whole answer.
      const indexStalled =
        (op.currentStepIndex ?? 0) === 0 && (op.progress ?? 0) > 0;
      const step =
        terminal || indexStalled || op.totalSteps == null
          ? undefined
          : `${op.currentStepIndex ?? 0}/${op.totalSteps}`;
      return {
        operationId: op.id,
        type: op.operationType,
        status: op.status,
        done: terminal,
        progress: terminal ? undefined : op.progress,
        step,
        error: untrusted(op.errorMessage, OPERATION_ERROR_MAX),
        note,
      };
    },
  }),
  defineTool({
    name: 'project_list',
    summary:
      'Projects you can create applications in; apps of one project share their building blocks.',
    routes: ['GET /projects'],
    description:
      "List the projects you can create applications in. A project is where an application lives and runs: applications of one project share a namespace, so they can use each other's building blocks. Pass a project's id as projectId to app_deploy_image, app_deploy_from_yaml or app_install; omitted, the application goes to your personal project. An application never changes project once created.",
    scope: MCP_SCOPE.APP_READ,
    inputSchema: {},
    run: async (_args, ctx) =>
      ctx.api.get<
        Array<{
          id: string;
          name: string;
          slug: string;
          ownerUserId?: string | null;
        }>
      >('/projects'),
  }),
  defineTool({
    name: 'app_list',
    summary:
      'Applications deployed on a cluster, filterable by kind (e.g. DATABASE) and lowercase status.',
    routes: ['GET /clusters/:clusterId/applications'],
    description:
      'List deployed applications on a cluster. clusterId is optional: if omitted and there is a single cluster, it is used automatically — only call cluster_list first when several clusters exist. Optional filters: category (system | user), kind (DATABASE | APPLICATION | TOOL | SYSTEM), status (lowercase: running, degraded, failed, ...). To find DATABASES use kind=DATABASE — "database" is a kind, NOT a category. Omit a filter to list everything.',
    scope: MCP_SCOPE.APP_READ,
    inputSchema: {
      clusterId: z.string().optional(),
      category: z.string().optional(),
      kind: z.string().optional(),
      status: z.string().optional(),
    },
    run: async (args, ctx) => {
      const clusterId = await resolveClusterId(ctx, args.clusterId);
      const category = matchEnum(
        'category',
        args.category,
        ApplicationCategory,
        'lower',
      );
      const kind = matchEnum('kind', args.kind, ApplicationKind, 'upper');
      const status = matchEnum(
        'status',
        args.status,
        ApplicationStatus,
        'lower',
      );
      // The route filters to what the caller may read and carries the address
      // enrichment this tool used to apply itself. The enum matching above stays
      // here to hand the model a message it can correct from, which a 400 is not.
      return ctx.api.get(`/clusters/${enc(clusterId)}/applications`, {
        category,
        kind,
        status,
      });
    },
    // The model only needs identity + status + the real link; the UI gets full DTOs.
    forModel: (data) => {
      const apps = data as Array<{
        id?: string;
        name?: string;
        slug?: string;
        status?: string;
        kind?: string;
        url?: string;
        internalUrl?: string;
        endpointStatus?: string;
        endpointError?: string;
      }>;
      return apps.map((a) => ({
        id: a.id,
        name: a.name,
        slug: a.slug,
        status: a.status,
        kind: a.kind,
        url: urlForModel(a),
      }));
    },
  }),
  defineTool({
    name: 'app_get',
    summary:
      'One application by id: status, image, replicas, access URL and any operation in progress.',
    routes: ['GET /applications/:id'],
    description:
      'Get one application by id: status, config, image, replicas, access URL, whether each push to its branch releases itself (deployOnPush), and any in-flight deploy/rollback operation.',
    scope: MCP_SCOPE.APP_READ,
    inputSchema: { id: z.string() },
    // Over the wire: `GET /applications/:id` carries
    // `AppAccessGuard`, so naming another tenancy's application here is refused
    // by the guard before the handler loads a row — which the in-process
    // `apps.findById` could never do, since no guard sits on a service call.
    run: (args, ctx) => ctx.api.get(`/applications/${enc(args.id)}`),
    // The full DTO (env, resources, metadata, revisions) is large; the model needs
    // identity, health, the real access link, and any in-flight operation.
    forModel: (data) => {
      const d = data as {
        id?: string;
        name?: string;
        slug?: string;
        status?: string;
        kind?: string;
        exposure?: string;
        imageRef?: string;
        replicas?: number;
        deployOnPush?: boolean;
        url?: string;
        internalUrl?: string;
        lastOperation?: { operationType?: string; status?: string };
      };
      return {
        id: d.id,
        name: d.name,
        slug: d.slug,
        status: d.status,
        kind: d.kind,
        exposure: d.exposure,
        imageRef: d.imageRef,
        replicas: d.replicas,
        deployOnPush: d.deployOnPush,
        url: urlForModel(d),
        lastOperation: d.lastOperation
          ? {
              type: d.lastOperation.operationType,
              status: d.lastOperation.status,
            }
          : undefined,
      };
    },
  }),
  defineTool({
    name: 'app_status',
    summary:
      'Live runtime health of an application: replicas desired/ready and rollout state.',
    routes: ['GET /applications/:id/runtime'],
    description:
      'Live runtime status of an application: replica counts (desired/ready/available), containers and rollout state — the current health, not the stored config.',
    scope: MCP_SCOPE.APP_READ,
    inputSchema: { id: z.string() },
    run: (args, ctx) => ctx.api.get(`/applications/${enc(args.id)}/runtime`),
    forModel: runtimeView,
  }),
  defineTool({
    name: 'app_availability',
    routes: ['GET /applications/:id/availability'],
    description:
      'Whether an application keeps answering, with its data, when one worker of its cluster is lost. highlyAvailable is true only with at least two copies on different nodes, no volume tied to one node, a real domain (not nip.io) and more than one node taking traffic; otherwise reasons lists each obstacle with what to change. The database and the cluster master stay single points either way — say so rather than promising more.',
    scope: MCP_SCOPE.APP_READ,
    inputSchema: { id: z.string() },
    run: (args, ctx) =>
      ctx.api.get(`/applications/${enc(args.id)}/availability`),
  }),
  defineTool({
    name: 'app_egress',
    routes: ['GET /applications/:appId/egress'],
    description:
      'Which ports this application may reach outside its cluster. An administrator sets the rule for the whole cluster; traffic inside the cluster is never restricted. Check it before blaming a timeout to an outside host on the application, and when a port is closed tell the person to ask their administrator rather than retrying.',
    scope: MCP_SCOPE.APP_READ,
    inputSchema: { id: z.string() },
    run: (args, ctx) => ctx.api.get(`/applications/${enc(args.id)}/egress`),
  }),
  defineTool({
    name: 'app_udp_ports',
    routes: ['GET /applications/:id/udp-ports'],
    description:
      'The public UDP ports an application publishes (video calls, game servers, VPNs) and whether the cluster firewall lets each one in. Flui never opens a UDP port on its own: a closed one is opened by someone who manages the cluster, from Cluster Firewalls in the dashboard. When a port is closed, say that and who can open it; never offer to open it yourself. unmanaged means the cluster has no firewall Flui manages; not-published means a trial app, which never gets one.',
    scope: MCP_SCOPE.APP_READ,
    inputSchema: { id: z.string() },
    run: (args, ctx) => ctx.api.get(`/applications/${enc(args.id)}/udp-ports`),
  }),
  defineTool({
    name: 'app_build_reporting',
    routes: ['GET /applications/:id/build-reporting'],
    description:
      'Whether the builds of an application can tell Flui they have finished. Applications of one repository used to share a single secret, and adding one could cut the others off: their builds succeed on GitHub and Flui never hears of it. Read it when a build is green on GitHub but no new version shows up in app_releases. connectionProblem, when present, is the reason Flui cannot read the repository on GitHub: builds then stay on record and are not released until the person puts the connection right. needsRepair says that the shared secret is the trouble and applications lists those sharing the secret, also when nothing looks wrong; hiddenApplications counts the ones this person cannot see. Changes nothing: the repair is app_build_reporting_repair.',
    scope: MCP_SCOPE.APP_READ,
    inputSchema: { id: z.string() },
    run: (args, ctx) =>
      ctx.api.get(`/applications/${enc(args.id)}/build-reporting`),
  }),
  defineTool({
    name: 'app_superseded_builds',
    routes: ['GET /applications/superseded-builds'],
    description:
      'The applications that release every new build of their branch and yet run something else than the newest one. running is null when the build they run is not on record: say then that it is not known whether it is older. lastRelease tells who made the last release and whether it went back to an earlier version on purpose, so ask before bringing such an application forward. Applications with automatic releases off are not listed. Changes nothing: app_deploy_image brings one to the image of its newest build.',
    scope: MCP_SCOPE.APP_READ,
    inputSchema: { clusterId: z.string().optional() },
    run: (args, ctx) =>
      ctx.api.get('/applications/superseded-builds', {
        clusterId: args.clusterId,
      }),
  }),
  defineTool({
    name: 'app_build_reporting_repair',
    routes: ['POST /applications/:id/build-reporting/repair'],
    description:
      'Replace the build secret a repository shares, on GitHub and for every application that reads it. Use it when app_build_reporting says needsRepair, and tell the person which applications it touches before calling. Tell them too that, if another Flui installation deploys from the same repository, its shared secret changes as well and its builds stop reporting back until it is repaired there: Flui cannot tell whether there is one. force replaces the secret even when nothing looks wrong: only when the person says the secret was changed on GitHub, or builds are still not heard of after a repair. A person has to allow it first. Nothing is committed, built or released. skipped lists the applications left as they were because their workflow does not read the shared secret: deploying each of them again from its repository gives it a secret of its own. Refused when the person may not deploy every application it would touch.',
    scope: MCP_SCOPE.APP_WRITE,
    inputSchema: { id: z.string(), force: z.boolean().optional() },
    run: (args, ctx) =>
      ctx.api.post(`/applications/${enc(args.id)}/build-reporting/repair`, {
        force: args.force === true,
      }),
  }),
  defineTool({
    name: 'app_debug',
    summary:
      'Why an application is failing or stuck: pod phase, crash reasons, missing secrets, recent events.',
    routes: ['GET /applications/:id/debug/pods'],
    description:
      "Diagnose WHY an application is failing, crashing or stuck — use this when app_status shows pods not ready or app_logs returns nothing (a pod that never started has no logs). Returns each pod's phase, per-container readiness/restart count and the exact failure reason (CrashLoopBackOff, ImagePullBackOff, OOMKilled, exit codes), any missing mounted Secrets/ConfigMaps, and the most recent Kubernetes events. For a failed CATALOG install (which is multi-component), call app_list to find its component apps, then app_debug the one that is not running. id is a single application id.",
    scope: MCP_SCOPE.APP_READ,
    inputSchema: { id: z.string() },
    // `GET /applications/:applicationId/debug/pods`. Note what the wire does
    // NOT add: PodDebugController names its parameter `:applicationId`, which
    // `AppAccessGuard` does not read, and mounts no per-application guard — so
    // this route is as open as it was and the conversion inherits exactly that.
    // Going over the wire makes the API's protection reach the agent; it never
    // invents protection the API does not have.
    run: (args, ctx) => ctx.api.get(`/applications/${enc(args.id)}/debug/pods`),
    forModel: podDebugView,
  }),
  defineTool({
    name: 'app_releases',
    summary:
      'Release history of an application (deploys and rollbacks), most recent first.',
    routes: ['GET /applications/:id/releases'],
    description:
      'List the deploy/rollback release history of an application, most recent first, with the commit each was built from (commitSha) and the exact image it ran (digest). digest null means it is not known which one ran: that version cannot be copied or promoted.',
    scope: MCP_SCOPE.APP_READ,
    inputSchema: {
      id: z.string(),
      limit: coerceNumber(z.number().int().positive().max(100)).optional(),
    },
    // The route answers `{ releases }` and takes no limit, so the envelope is
    // unwrapped and the cap applied here — the tool's contract to the model
    // (a list, newest first, at most `limit` long) is unchanged.
    run: async (args, ctx) => {
      const page = await ctx.api.get<{ releases?: unknown[] }>(
        `/applications/${enc(args.id)}/releases`,
      );
      const releases = page.releases ?? [];
      return args.limit ? releases.slice(0, args.limit) : releases;
    },
  }),
  defineTool({
    name: 'app_events',
    summary:
      'History of an application: deploys, rollbacks, scaling, most recent first.',
    routes: ['GET /applications/:id/events'],
    description:
      'List audit/history events for an application (deploy, rollback, scale, ...), most recent first. A deploy or a rollback carries revisionNumber, commitSha and imageDigest, null when not known.',
    scope: MCP_SCOPE.APP_READ,
    inputSchema: {
      id: z.string(),
      eventType: z.string().optional(),
      limit: coerceNumber(z.number().int().positive().max(200)).optional(),
      offset: coerceNumber(z.number().int().nonnegative()).optional(),
    },
    run: (args, ctx) =>
      ctx.api.get(`/applications/${enc(args.id)}/events`, {
        type: args.eventType,
        limit: args.limit,
        offset: args.offset,
      }),
  }),
  defineTool({
    name: 'app_manifest_validate',
    summary:
      'Check a flui.yaml (kind: Application) without deploying: schema, plus whether it would deploy here (wouldDeploy, checks).',
    routes: ['POST /applications/manifest/validate'],
    description:
      'Check a flui.yaml you wrote (kind: Application) WITHOUT deploying it. Two halves, and they answer different questions: the schema says the file is well-formed, and `checks` say whether it would land HERE — the target cluster, the connected repository, the credentials the build needs, live capacity against the resources it asks for, whether it would create an application or update one, and how it is reached. A manifest can satisfy the schema perfectly and fail every one of the checks. Read `wouldDeploy` for the verdict, and read each check by its status: `fail` blocks, `warn` is a consequence to relay rather than a problem to fix, and `unknown` means this installation COULD NOT ANSWER — never report an unknown as a failure, and never rewrite a manifest because of one. Deploying onto the control cluster is supported and shows as a `warn`, not an error: it is the normal shape for a single-machine installation. Use this for kind: Application; `spec_validate` is the catalog contract and will reject an Application manifest as the wrong kind. The response also carries `effectiveYaml`, the manifest as it would actually be applied once the branch environment and any stored overrides are merged in.',
    scope: MCP_SCOPE.APP_READ,
    inputSchema: {
      yaml: z.string().describe('The flui.yaml, verbatim.'),
      clusterId: z
        .string()
        .optional()
        .describe(
          'Which cluster to weigh it against. Omit with a single cluster.',
        ),
      repoFullName: z
        .string()
        .optional()
        .describe(
          'owner/repo. Omit and the repository check is left unanswered rather than failed.',
        ),
      branch: z.string().optional().describe('Default: main.'),
    },
    run: async (args, ctx) => {
      const clusterId = await resolveClusterId(ctx, args.clusterId as string);
      return ctx.api.post('/applications/manifest/validate', {
        yaml: args.yaml,
        clusterId,
        repoFullName: args.repoFullName,
        branch: args.branch ?? 'main',
      });
    },
  }),
  defineTool({
    name: 'app_deploy_from_yaml',
    routes: ['POST /applications/deploy-from-yaml'],
    description:
      'Deploy a CUSTOM application from a flui.yaml manifest (kind: Application) you compose for the user. Validate it first with app_manifest_validate, which checks it against this installation and not only against the schema. A real deploy requires a connected GitHub repository (repoFullName as owner/repo) — Flui builds it via GitHub Actions; set validateOnly:true to check the manifest without deploying or needing a repo (the response then carries effectiveYaml, the manifest as it would be applied). clusterId is optional (the sole cluster is used). Use overrides for what belongs to the installation rather than to the code: overrides.name installs the same repo and branch a SECOND time (it is part of the app identity, so pass it on every later deploy of that install), overrides.domain.fqdn gives it its own hostname, overrides.exposure switches public/internal. Overrides are remembered on the app and re-applied on later deploys, so they never silently revert to the manifest. When the response carries `warnings`, say each one to the person: a cluster with an arm server answers "Arm server: apps deployed from a repository are built for x86 and will not run on it. Catalog apps run normally." The deploy still goes ahead.',
    scope: MCP_SCOPE.APP_WRITE,
    inputSchema: {
      yaml: z.string(),
      repoFullName: z.string().optional(),
      clusterId: z.string().optional(),
      projectId: z
        .string()
        .optional()
        .describe(
          'Project to deploy into, and therefore the namespace it runs in (from project_list). The same repository, branch and name in two projects are two applications. Omitted: the application that already exists is updated where it is, and a new one goes to the personal project. It cannot be changed afterwards.',
        ),
      branch: z.string().optional(),
      validateOnly: z.boolean().optional(),
      allowMasterPlacement: z
        .boolean()
        .optional()
        .describe(ALLOW_CONTROL_SERVER),
      envOverrides: z.record(z.string(), z.string()).optional(),
      overrides: z
        .object({
          name: z.string().optional(),
          exposure: z.enum(['public', 'internal']).optional(),
          domain: z
            .object({
              auto: z.boolean().optional(),
              tls: z.boolean().optional(),
              fqdn: z.string().optional(),
              hostnameMode: z.enum(['ip', 'domain']).optional(),
              certChallenge: z.enum(['http-01', 'dns-01']).optional(),
              certificateProvider: z
                .enum(['lets-encrypt', 'lets-encrypt-staging'])
                .optional(),
            })
            .strict()
            .optional(),
        })
        .strict()
        .optional(),
    },
    run: async (args, ctx) => {
      const dto: DeployFromYamlDto = {
        yaml: args.yaml,
        clusterId: await resolveClusterId(ctx, args.clusterId),
        // Omitted, not blanked. An empty string fails `@IsNotEmpty` in the pipe, which runs before
        // the controller — so the documented "validateOnly without a repo" was answered with a 400
        // and the description was telling callers something the code refused.
        repoFullName: args.repoFullName as string,
        branch: args.branch,
        validateOnly: args.validateOnly,
        envOverrides: args.envOverrides,
        overrides: args.overrides,
        projectId: args.projectId,
        allowMasterPlacement: args.allowMasterPlacement,
      };
      // The route asks `assertCanCreate` before anything is written — a scoped
      // grant only authorises the creations its selector reaches, and a sandbox
      // guest only its own tenancy's cluster. In process none of that ran.
      return ctx.api.post('/applications/deploy-from-yaml', dto);
    },
  }),
  defineTool({
    name: 'app_deploy_image',
    routes: ['POST /clusters/:clusterId/applications'],
    description:
      'Deploy a CUSTOM application straight from a container image you already have — no repository, no build, no manifest to write. Creates the application and starts its first deploy in one call. This is ONE way to reach a running app and not the required one: it stands equal to repo_map (reads a connected repository and renders the manifest for you) and app_deploy_from_yaml (you write the flui.yaml yourself) — reach for this one when the image already exists and describing the app any other way would be extra work for no reason; Flui is not the only way to get from code to a container, and bringing your own carries the same standing as the two routes that go through it. ' +
      'clusterId is optional (the sole cluster is used automatically). name identifies the application — a unique slug is generated from it. port is the container port Flui routes traffic to (omit it for a worker with no inbound traffic). exposure is "public" (default: Ingress + certificate + DNS on a public hostname) or "internal" (ClusterIP only, reached through the Flui dashboard\'s proxy). env sets plain, non-secret environment variables — never pass a real secret here: deploy first and set it afterwards with app_variable_set, or ask the person for it with app_variable_request. ' +
      'Returns the created application together with the deploy operation it started; follow the `note` in the result — it is surface-specific — and confirm with operation_status before telling anyone the app is actually live, since this call only enqueues the deploy.',
    scope: MCP_SCOPE.APP_WRITE,
    inputSchema: {
      image: z
        .string()
        .describe(
          'Container image reference, e.g. "ghcr.io/acme/api:1.4.0" or "nginx:1.25". Any registry Flui can reach works — Flui does not need to have built it.',
        ),
      name: z.string(),
      clusterId: z.string().optional(),
      projectId: z
        .string()
        .optional()
        .describe(
          "Project the new application belongs to, and therefore the namespace it runs in (from project_list). Omitted: the caller's personal project. It cannot be changed afterwards.",
        ),
      port: coerceNumber(z.number().int().min(1).max(65535)).optional(),
      exposure: z.enum(['public', 'internal']).optional(),
      env: z
        .record(z.string(), z.string())
        .optional()
        .describe(
          'Plain (non-secret) environment variables, as name: value. Never put a real secret here.',
        ),
    },
    run: async (args, ctx) => {
      const clusterId = await resolveClusterId(ctx, args.clusterId);
      const dto: CreateApplicationDto = {
        name: args.name,
        category: ApplicationCategory.USER,
        sourceType: ApplicationSourceType.DOCKER_IMAGE,
        sourceConfig: { type: 'docker_image', imageRef: args.image },
        projectId: args.projectId,
        port: args.port,
        exposure: args.exposure as ApplicationExposure | undefined,
        env: args.env
          ? Object.entries(args.env).map(([name, value]) => ({ name, value }))
          : undefined,
        // The whole point of this tool is to ship the image, not merely record
        // it — without this the app is created with no workload at all and the
        // description's promise ("reach a running app") would be false.
        autoDeploy: true,
      };
      // `assertCanCreate` runs on the route (and, for a sandbox guest, pins the
      // creation to its own tenancy cluster) — none of which an in-process call
      // would ever meet. The route also carries `@ActionCycle`: a credential
      // with no standing approval gets back a proposal, which `runGated`
      // already turns into an `approval_required` wait — nothing extra to do here.
      const result = await ctx.api.post<{
        application?: {
          id?: string;
          name?: string;
          slug?: string;
          url?: string;
          internalUrl?: string;
          endpointStatus?: string;
          endpointError?: string;
        };
        operation?: { id?: string; status?: string } | null;
      }>(`/clusters/${enc(clusterId)}/applications`, dto);
      const app = result.application;
      const op = result.operation;
      return {
        id: app?.id,
        name: app?.name,
        slug: app?.slug,
        url: app ? urlForModel(app) : undefined,
        ...startedOutcome(
          ctx,
          op?.id ?? '',
          op?.status ?? 'PENDING',
          `Deploy ${args.name}`,
        ),
      };
    },
  }),
  defineTool({
    name: 'app_deploy',
    routes: ['POST /applications/:id/deploy'],
    description:
      'Trigger a deploy of an existing application. Provide a specific image/commit/build, or set useCurrentImage to redeploy the current one. A version deployed here stays until the next push to the branch builds a newer one when the application follows its branch (deployOnPush in app_get); say so when you pin an older version.',
    scope: MCP_SCOPE.APP_WRITE,
    inputSchema: {
      id: z.string(),
      imageRef: z.string().optional(),
      commitSha: z.string().optional(),
      buildId: z.string().optional(),
      useCurrentImage: coerceBoolean().optional(),
      reason: z.string().optional(),
    },
    run: async (args, ctx) => {
      const dto: DeployApplicationDto = {
        imageRef: args.imageRef,
        commitSha: args.commitSha,
        buildId: args.buildId,
        useCurrentImage: args.useCurrentImage,
        reason: args.reason,
      };
      // The author is no longer this tool's to pass: the route reads it off the
      // request, so the operation and the release record carry
      // whoever the credential belongs to rather than whoever the tool said.
      const op = await ctx.api.post<Record<string, unknown>>(
        `/applications/${enc(args.id)}/deploy`,
        dto,
      );
      // Carried through so the model can name the application when it comes
      // back with operation_status — that is the route a non-administrator is
      // allowed to read the operation on.
      return { ...op, applicationId: args.id };
    },
    forModel: operationView,
  }),
  defineTool({
    name: 'app_auto_deploy',
    summary:
      'Turn on or off whether each push to an application’s branch releases itself.',
    routes: ['PATCH /applications/:id'],
    description:
      'Turn on or off whether each push to the branch of an application built from a repository releases itself. A push always builds a new version and records it (app_releases). Off, the default: the version waits for a person or you to release it with app_deploy. On: each new build is released once it succeeds, and a version released by hand stays until the next push builds a newer one. Read the current setting with app_get (deployOnPush). Turning it on hands every future push straight to production, so do it only when the person asked for it.',
    scope: MCP_SCOPE.APP_WRITE,
    inputSchema: {
      id: z.string(),
      enabled: z.boolean(),
    },
    run: async (args, ctx) => {
      const app = await ctx.api.patch<{ id?: string; deployOnPush?: boolean }>(
        `/applications/${enc(args.id)}`,
        { deployOnPush: args.enabled },
      );
      return { id: app.id, deployOnPush: app.deployOnPush };
    },
  }),
  defineTool({
    name: 'app_scale',
    routes: ['PATCH /applications/:appId/replicas'],
    description:
      'Set the number of running replicas for an application (0–20). Use 0 to stop it, or a higher number to scale out. While autoscaling is on a fixed number is refused (409), because the autoscaler would undo it: change the range with app_autoscale, or turn it off first.',
    scope: MCP_SCOPE.APP_WRITE,
    inputSchema: {
      id: z.string(),
      replicas: z.number().int().min(0).max(20),
    },
    // Over the wire — a write, so the guard derives `app:write` rather than
    // `app:read`. Note what going over the wire does NOT do:
    // `AppManagementController` carries no `AppAccessGuard`, so this route is
    // as open as it was and the conversion inherits exactly that. Calling the
    // API makes its protection reach the agent; it does not invent protection
    // the API does not have.
    run: (args, ctx) =>
      ctx.api.patch(`/applications/${enc(args.id)}/replicas`, {
        replicas: args.replicas,
      }),
    forModel: runtimeView,
  }),
  defineTool({
    name: 'app_autoscale',
    routes: ['PUT /applications/:appId/autoscaling'],
    description:
      'Let an application’s replica count follow its CPU load, between `min` and `max` (1–20), or turn that off with `enabled: false`. Works for apps published from an image as well as from a repository. The cluster is changed at once. Replicas that find no room wait for a node, which is what makes the cluster’s scaling group add one — say so when the group is manual. For an app deployed from flui.yaml the range lives in its manifest (`deploy.scaling`): the call is refused (409) and you should propose the manifest change instead; only `targetCPU` can be changed here. Refused (400) for an app that keeps data on each replica.',
    scope: MCP_SCOPE.APP_WRITE,
    inputSchema: {
      id: z.string(),
      enabled: z.boolean(),
      min: z.number().int().min(1).max(20).optional(),
      max: z.number().int().min(1).max(20).optional(),
      targetCPU: z
        .number()
        .int()
        .min(10)
        .max(95)
        .optional()
        .describe(
          'Average CPU use per replica, in percent of what it reserves, above which one is added.',
        ),
    },
    run: (args, ctx) =>
      ctx.api.put(`/applications/${enc(args.id)}/autoscaling`, {
        enabled: args.enabled,
        min: args.min,
        max: args.max,
        targetCPU: args.targetCPU,
      }),
  }),
  defineTool({
    name: 'app_restart',
    routes: ['POST /applications/:appId/restart'],
    description:
      'Trigger a rolling restart of an application (recreates its pods without changing the image or config).',
    scope: MCP_SCOPE.APP_WRITE,
    inputSchema: { id: z.string() },
    run: (args, ctx) =>
      ctx.api.post(`/applications/${enc(args.id)}/restart`, {}),
    forModel: runtimeView,
  }),
  defineTool({
    name: 'app_stop',
    routes: ['POST /applications/:id/stop'],
    description:
      'Stop an application (scale it to 0 replicas). It stays deployed and can be started again later.',
    scope: MCP_SCOPE.APP_WRITE,
    inputSchema: { id: z.string() },
    // The route returns the application, not the runtime summary the service
    // method returned — same effect on the cluster, different body — so the
    // projection reads the application's own fields instead.
    run: (args, ctx) => ctx.api.post(`/applications/${enc(args.id)}/stop`, {}),
    forModel: replicaStateView,
  }),
  defineTool({
    name: 'app_start',
    routes: ['POST /applications/:id/start'],
    description:
      'Start a previously stopped application (restore its replicas and mark it running).',
    scope: MCP_SCOPE.APP_WRITE,
    inputSchema: { id: z.string() },
    run: (args, ctx) => ctx.api.post(`/applications/${enc(args.id)}/start`, {}),
    forModel: replicaStateView,
  }),
  defineTool({
    name: 'app_removal_preview',
    routes: ['GET /applications/:id/removal-preview'],
    description:
      'What removing this application would take away, WITHOUT removing anything. Read this before app_delete and tell the person the `dataWarning` sentence — removal deletes the volumes too, and it cannot be undone. Also says whether the id belongs to a multi-component catalog install, in which case every component listed goes at once. If `volumesKnown` is false the cluster could not be read: an empty `volumes` then means "not known", never "no data".',
    scope: MCP_SCOPE.APP_READ,
    inputSchema: { id: z.string() },
    run: (args, ctx) =>
      ctx.api.get(`/applications/${enc(args.id)}/removal-preview`),
    forModel: removalPreviewView,
  }),
  defineTool({
    name: 'app_delete',
    routes: ['DELETE /applications/:id/install'],
    description:
      'Remove an INSTALLED application by its id and clean up its resources, INCLUDING its persistent volumes — the data goes with it and cannot be recovered. Call app_removal_preview first and repeat its `dataWarning`, and the databases in `servicesRemoved` and `keptNote`, to the person before doing this. Its databases go only when you pass the `services` ids of the preview; without them they stay and `keptNote` says so. Find the id with app_list first — the catalog only lists installable definitions, not what is installed. Works for both catalog-installed apps (removes the entire multi-component install) and custom apps; you do NOT need to know which it is. Returns an async operation — confirm via operation_status. Destructive.',
    scope: MCP_SCOPE.APP_DESTRUCTIVE,
    inputSchema: REMOVAL_INPUT,
    run: (args, ctx) => removeApplication(ctx, args.id, args.services),
  }),
];
