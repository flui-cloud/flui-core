import { NotFoundException } from '@nestjs/common';
import { z } from 'zod';
import { InstallCatalogAppDto } from '../../catalog/dto/install-catalog-app.dto';
import { rankBySimilarity } from '../../catalog/utils/catalog-fuzzy.util';
import { SANDBOX_DOES_NOT_FIT_CODE } from '../../sandbox/constants/sandbox-install-fit';
import { MCP_SCOPE } from '../constants/mcp-scopes';
import {
  defineTool,
  McpToolContext,
  REMOVAL_INPUT,
  removeApplication,
  resolveClusterId,
  startedOutcome,
  ToolDef,
} from './mcp-tool.util';

/** Path-segment safety: a slug from a model is input, not a literal. */
const enc = encodeURIComponent;

interface CatalogApp {
  slug: string;
  name: string;
  category?: string;
  description?: string;
  tags?: string[];
  alternativeTo?: string[];
}

/**
 * For a guest, the trial space is what an install meets first: an app that
 * does not fit it is refused whatever the cluster has free, so the detail says
 * so before the model plans an install around it.
 */
async function withTrialFit<T extends object>(
  detail: T,
  slug: string,
  clusterId: string,
  ctx: McpToolContext,
): Promise<T> {
  const fit = await ctx.api
    .post<{
      canDeploy?: boolean;
      reasonMessage?: string | null;
    }>(`/catalog/${enc(slug)}/capacity-preview`, { clusterId })
    .catch(() => null);
  if (fit?.canDeploy !== false) return detail;
  return {
    ...detail,
    installable: false,
    notInstallableReason: SANDBOX_DOES_NOT_FIT_CODE,
    notInstallableMessage: fit.reasonMessage ?? undefined,
  };
}

/**
 * A wrong slug comes back as a 404 from the route now, not as a Nest exception
 * thrown in the same process — so the "did you mean" branch has to recognise
 * both, or it stops firing the day the last in-process caller goes.
 */
function isNotFound(err: unknown): boolean {
  return (
    err instanceof NotFoundException ||
    (err as { status?: number } | undefined)?.status === 404
  );
}

/** Catalog discovery tools (read tier) plus gated install (write). */
export const CATALOG_TOOLS: ToolDef[] = [
  defineTool({
    name: 'catalog_search',
    summary:
      'Search the catalog of installable apps and building blocks by name, category or tag.',
    routes: ['GET /catalog'],
    description:
      'Search the Flui catalog of installable apps and building blocks by free-text name, category, or tags. The search is tolerant: if no exact match is found it falls back to the closest apps by name similarity, so prefer searching by the app NAME the user said rather than guessing a slug. Results may be near-matches ranked by relevance — read the `name` to pick the right one (confirm with the user if ambiguous).',
    scope: MCP_SCOPE.CATALOG_READ,
    inputSchema: {
      search: z.string().optional(),
      category: z.string().optional(),
      tags: z.array(z.string()).optional(),
    },
    run: async (args, ctx) => {
      const query = {
        search: args.search,
        category: args.category,
        tags: args.tags,
      };
      const results = await ctx.api.get<CatalogApp[]>('/catalog', query);
      if (results.length > 0 || !args.search) return results;
      // Substring LIKE missed — rank by similarity so a near-name still
      // surfaces. Two reads of the same open listing, in that order and never
      // interleaved with a write: nothing here can race with anything.
      const pool = await ctx.api.get<CatalogApp[]>('/catalog', {
        category: args.category,
        tags: args.tags,
      });
      return rankBySimilarity(args.search, pool);
    },
    // A catalog listing can be long — the model gets the essentials.
    forModel: (data) => {
      const apps = data as Array<{
        slug?: string;
        name?: string;
        category?: string;
        description?: string;
      }>;
      return apps.map((a) => ({
        slug: a.slug,
        name: a.name,
        category: a.category,
        description: a.description,
      }));
    },
  }),
  defineTool({
    name: 'catalog_get_app',
    summary:
      'Detail of one catalog app: inputs, dependencies and whether it can be installed on the cluster now.',
    routes: ['GET /catalog/:slug', 'POST /catalog/:slug/capacity-preview'],
    description:
      'Get the full detail of one catalog app by slug: required user inputs, dependencies, exposure, and whether it can be installed on the target cluster right now. ALWAYS call this before app_install and check `installable` — if it is false the install will be refused, so tell the user the missing requirement (e.g. the cluster needs DNS + TLS for internal apps) and how to resolve it instead of attempting the install. For a free-trial guest, `installable` is also false when the app does not fit their trial space: `notInstallableMessage` says why in words to repeat as they are. If the slug is wrong the error lists the closest slugs ("did you mean …") — retry with one of those rather than telling the user the app is absent. The cluster is auto-resolved when there is a single one.',
    scope: MCP_SCOPE.CATALOG_READ,
    inputSchema: {
      slug: z.string(),
      clusterId: z.string().optional(),
    },
    run: async (args, ctx) => {
      // Soft-resolve the cluster so installability is computed even when the model
      // omits clusterId; with several clusters and none given, fall back to undefined.
      let clusterId = args.clusterId;
      if (!clusterId) {
        try {
          clusterId = await resolveClusterId(ctx);
        } catch {
          clusterId = undefined;
        }
      }
      try {
        const detail = await ctx.api.get<object>(`/catalog/${enc(args.slug)}`, {
          clusterId,
        });
        return ctx.isSandbox && clusterId
          ? await withTrialFit(detail, args.slug, clusterId, ctx)
          : detail;
      } catch (err) {
        // Surface the closest slugs on a wrong guess so the model retries.
        if (!isNotFound(err)) throw err;
        const suggestions = rankBySimilarity(
          args.slug,
          await ctx.api.get<CatalogApp[]>('/catalog', {}),
        );
        if (!suggestions.length) throw err;
        const list = suggestions.map((s) => `${s.slug} (${s.name})`).join(', ');
        throw new NotFoundException(
          `Catalog app "${args.slug}" not found. Did you mean: ${list}? Retry with the exact slug.`,
        );
      }
    },
    forModel: (data) => {
      const d = data as {
        name?: string;
        slug?: string;
        version?: string;
        exposure?: string;
        installable?: boolean;
        notInstallableReason?: string;
        notInstallableMessage?: string;
        notInstallableDetails?: unknown;
        userInputPrompts?: Array<{ name: string; default?: string }>;
        dependencies?: Array<{ ref?: string; required?: boolean }>;
        options?: Array<{
          key: string;
          default: boolean;
          description?: string;
          requires?: string;
        }>;
      };
      return {
        name: d.name,
        slug: d.slug,
        version: d.version,
        exposure: d.exposure,
        installable: d.installable,
        notInstallableReason: d.notInstallableReason,
        notInstallableMessage: d.notInstallableMessage,
        missingRequirements: d.notInstallableDetails,
        requiredInputs: (d.userInputPrompts ?? [])
          .filter((p) => p.default === undefined)
          .map((p) => p.name),
        dependencies: (d.dependencies ?? []).map((dep) => ({
          ref: dep.ref,
          required: dep.required,
        })),
        options: (d.options ?? []).map((o) => ({
          key: o.key,
          default: o.default,
          description: o.description,
          ...(o.requires ? { requires: o.requires } : {}),
        })),
      };
    },
  }),
  defineTool({
    name: 'catalog_udp_ports',
    routes: ['POST /catalog/:slug/udp-ports'],
    description:
      'Before installing a catalog app that publishes UDP ports (video calls, for example): whether the chosen cluster firewall opens each one, and which app already holds it. A held port refuses the install. A closed one does not, but the app will not be reachable on it until someone who manages the cluster adds an inbound UDP rule in Cluster Firewalls; say so before installing. Temporary instances cannot have public UDP ports, so a key limited to them is refused here.',
    scope: MCP_SCOPE.APP_READ,
    inputSchema: { slug: z.string(), clusterId: z.string() },
    run: (args, ctx) =>
      ctx.api.post(`/catalog/${enc(args.slug)}/udp-ports`, {
        clusterId: args.clusterId,
      }),
  }),
  defineTool({
    name: 'app_install',
    routes: ['POST /catalog/:slug/install'],
    description:
      "Install a catalog app on a cluster. Provide the catalog `slug` (from catalog_search) and a `displayName`. clusterId is optional (the sole cluster is used automatically). Optional: domain (a custom FQDN; omitted, Flui auto-assigns one when the cluster has DNS+TLS), authMode, exposure, options (feature toggles), userInputs (answers to the app's required inputs — call catalog_get_app first to see which are required), envOverrides. Inspect catalog_get_app before installing so required userInputs and dependencies are satisfied. Returns immediately with an operationId; the install then runs in the background. Follow the `note` in the result for what to do next — it is surface-specific.",
    scope: MCP_SCOPE.APP_WRITE,
    inputSchema: {
      slug: z.string(),
      displayName: z.string(),
      clusterId: z.string().optional(),
      projectId: z
        .string()
        .optional()
        .describe(
          "Project the new application belongs to, and therefore the namespace it runs in (from project_list). Omitted: the caller's personal project. It cannot be changed afterwards.",
        ),
      domain: z.string().optional(),
      authMode: z.enum(['native', 'oidc', 'proxy', 'none']).optional(),
      identityInstallId: z
        .string()
        .optional()
        .describe(
          'With authMode oidc: the identity install (from identity_installs_list) the app signs its users in with. Omitted: Flui sign-in, which is for the people who operate Flui — not for the app’s own users.',
        ),
      exposure: z.enum(['public', 'internal']).optional(),
      options: z
        .record(z.string(), z.boolean())
        .optional()
        .describe(
          'Feature switches the app declares (catalog_get_app lists them with their defaults); omitted keys take the default. PostgreSQL: `pooler` (default true: FLUI_CONNECTION_URL goes through a connection pooler, FLUI_DIRECT_URL stays direct) and `poolerSessionMode` (default false: transaction pooling; true for apps that use LISTEN/NOTIFY, session advisory locks or session SET).',
        ),
      userInputs: z.record(z.string(), z.string()).optional(),
      envOverrides: z.record(z.string(), z.string()).optional(),
      dependencyChoices: z
        .array(
          z.object({
            alias: z.string(),
            mode: z.enum(['DEDICATED', 'REUSE_EXISTING']),
            existingApplicationId: z.string().optional(),
          }),
        )
        .optional()
        .describe(
          'One per dependency catalog_get_app lists for the app (by its `as` alias): DEDICATED installs a new block for it, REUSE_EXISTING with existingApplicationId reuses one already running. Debezium needs `kafka`.',
        ),
    },
    run: async (args, ctx) => {
      const dto: InstallCatalogAppDto = {
        clusterId: await resolveClusterId(ctx, args.clusterId),
        projectId: args.projectId,
        displayName: args.displayName,
        domain: args.domain,
        authMode: args.authMode,
        identityInstallId: args.identityInstallId,
        exposure: args.exposure,
        options: args.options,
        userInputs: args.userInputs,
        envOverrides: args.envOverrides,
        dependencyChoices: args.dependencyChoices as
          | InstallCatalogAppDto['dependencyChoices']
          | undefined,
      };
      // `assertCanCreate` runs on the route, and for a sandbox guest it also
      // pins the install to the cluster its tenancy was built on — neither of
      // which an in-process service call ever met.
      const install = await ctx.api.post<{
        id: string;
        displayName: string;
        status: string;
        operationId?: string;
      }>(`/catalog/${enc(args.slug)}/install`, dto);
      const started = startedOutcome(
        ctx,
        install.operationId ?? '',
        install.status,
        `Install ${install.displayName}`,
      );
      // `installId` is the one identifier here that no other tool accepts, and
      // it sits next to an instruction to pass an id on to `operation_status`.
      // Measured: an agent reads "the tool that started it hands it back",
      // passes this, and gets a 404 whose advice — look it up first — cannot be
      // followed, because the application does not exist until the install
      // finishes. So the note says which id goes where, and that the name the
      // person chose is not the name the application will carry.
      return {
        installId: install.id,
        slug: args.slug,
        displayName: install.displayName,
        ...started,
        note: `${started.note ?? ''} Use operationId alone for operation_status — installId is NOT an application id and no tool takes it, and no application exists to name until this finishes. Once it is done, find the application with app_list: it is named after the catalog app with a random suffix, not "${install.displayName}".`.trim(),
      };
    },
  }),
  defineTool({
    name: 'app_install_finish',
    routes: ['GET /applications/:id', 'POST /catalog/installs/:id/resume'],
    description:
      'Finish the setup of a catalog app whose install FAILED after its applications were made: it took too long to start, or one of the last steps (creating the administrator, for example) failed. Takes the id of any of its applications, from app_list. It goes on from where it stopped: applications, databases and addresses are kept and nothing is created twice. Flui also does this by itself, three times at most, once the app runs. Refused when there is nothing to finish. Returns immediately with an operationId.',
    scope: MCP_SCOPE.APP_WRITE,
    inputSchema: { id: z.string() },
    run: async (args, ctx) => {
      const app = await ctx.api.get<{
        name: string;
        catalogInstallId?: string;
      }>(`/applications/${enc(args.id)}`);
      if (!app.catalogInstallId) {
        throw new NotFoundException(
          `"${app.name}" was not installed from the catalog, so it has no setup to finish.`,
        );
      }
      const install = await ctx.api.post<{
        status: string;
        operationId?: string;
      }>(`/catalog/installs/${enc(app.catalogInstallId)}/resume`, {});
      return startedOutcome(
        ctx,
        install.operationId ?? '',
        install.status,
        `Finish the setup of ${app.name}`,
      );
    },
  }),
  defineTool({
    name: 'app_uninstall',
    routes: ['DELETE /applications/:id/install'],
    description:
      'Remove an INSTALLED app by its application id, INCLUDING its persistent volumes — the data goes with it and cannot be recovered. Call app_removal_preview first and repeat its `dataWarning`, and the databases in `servicesRemoved` and `keptNote`, to the person before doing this. Its databases go only when you pass the `services` ids of the preview; without them they stay and `keptNote` says so. Find the id with app_list first — the catalog only lists installable definitions, not what is installed. Removes catalog-installed apps (the entire multi-component install) as well as custom apps; you do NOT need to know which it is. Returns immediately with an operationId; removal then runs in the background. Follow the `note` in the result for what to do next — it is surface-specific. Destructive.',
    scope: MCP_SCOPE.APP_DESTRUCTIVE,
    inputSchema: REMOVAL_INPUT,
    run: (args, ctx) => removeApplication(ctx, args.id, args.services),
  }),
];
