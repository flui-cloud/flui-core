import { z } from 'zod';
import { MCP_SCOPE } from '../constants/mcp-scopes';
import { defineTool, ToolDef } from './mcp-tool.util';
import { inTheDashboard, runCommand } from './handover';

/**
 * The credentials an agent may ask for and must never hold.
 *
 * `app_variable_request` proved the shape a year of design argued about: the
 * tool takes no value, returns whether the thing is configured, and hands the
 * person a verb of their own. It was the only one. The ratified sorting
 * (`FABLE_SMISTAMENTO.md` §2) named seven more destinations that reach
 * encrypted storage and had no tool at all — so an agent asked to connect a
 * mail provider or a backup target had nothing to offer but a wall.
 *
 * Seven tools for eight ratified rows: two of them — "the GitHub PAT" and "the
 * packages token" — name **one** stored credential. Where GitHub is connected
 * with a personal access token, that token is also the packages token; where it
 * is connected with a GitHub App, the packages token is the only personal token
 * Flui keeps, because App tokens cannot read container packages. Connecting the
 * account itself is `github_connect`'s handover, not a tool here.
 *
 * **What every one of them refuses to do**, stated once because it is the whole
 * point:
 *
 *  1. **no value argument, ever.** Not optional, not "for automation": an
 *     argument is context, and context is transcript;
 *  2. **it reports WHETHER, never WHAT.** Every result answers "is this
 *     configured", and nothing on this path can answer with the value;
 *  3. **the privileged write is not performed here.** These carry read-tier
 *     scopes and make read calls. The write is the person's, through their own
 *     credential — which is also why an agent key being refused the underlying
 *     route is not a bug to route around.
 *
 * **Three of the six hand over to a screen rather than a command**, and say so
 * plainly instead of inventing a link. See {@link inTheDashboard}: the tool
 * surface reaches the product only through the API, and no route hands back the
 * instance's own public origin. That is a declared gap with a known fix, not a
 * design.
 */

/** Path-segment safety: a value from a model is input, not a literal. */
const enc = encodeURIComponent;

/** What a "still not there" answer says, so an agent parks instead of retrying. */
const STOP_AND_CARRY_ON =
  'This is a state, not a failure: stop here, do not retry, and carry on with everything that does not depend on it.';

export const CREDENTIAL_HANDOVER_TOOLS: ToolDef[] = [
  defineTool({
    name: 'api_key_request',
    routes: ['GET /auth/api-keys'],
    description:
      'Ask a PERSON to mint you an API key — the credential you would present on a later call, or hand to another agent. ' +
      'To add a scope to the key you are already connected with, use `credential_scope_request` instead. ' +
      'You must never mint one yourself and there is no argument here that could carry one back: a key is issued once, shown once, and the person keeps it. ' +
      'Say which scopes you need and why; the person decides whether to grant them. ' +
      'Returns the keys that already exist on this account — their names, scopes and whether they are revoked, never their values.',
    scope: MCP_SCOPE.APP_READ,
    inputSchema: {
      purpose: z
        .string()
        .describe(
          'What the key is for, in one line. The person reads this before deciding.',
        ),
      scopes: z
        .array(z.string())
        .optional()
        .describe(
          'The mcp:* scopes you need, e.g. ["mcp:app:read"]. Ask for the least that does the job — a scope the issuer does not hold is refused, not trimmed.',
        ),
      temporaryInstancesOnly: z
        .boolean()
        .optional()
        .describe(
          'True when the job is only to create, update and remove temporary instances: the key then cannot change anything permanent.',
        ),
    },
    run: async (args, ctx) => {
      const existing = await ctx.api.get<
        Array<{
          id?: string;
          name?: string;
          scopes?: string[] | null;
          revoked?: boolean;
          temporaryInstancesOnly?: boolean;
        }>
      >('/auth/api-keys');
      const keys = (Array.isArray(existing) ? existing : [])
        .filter((k) => !k.revoked)
        .map((k) => ({
          name: k.name,
          scopes: k.scopes ?? 'no ceiling',
          ...(k.temporaryInstancesOnly ? { temporaryInstancesOnly: true } : {}),
        }));

      // Named scopes go into the command; `--unscoped` never does. Putting the
      // widest credential the instance can issue into a line an agent relays
      // would make asking for everything the path of least resistance.
      const asked = args.scopes?.length ? args.scopes : undefined;
      const command = [
        'flui auth generate-api-key',
        '--name <name>',
        ...(asked ?? []).map((s) => `--scope ${s}`),
        ...(args.temporaryInstancesOnly ? ['--temporary-instances-only'] : []),
      ].join(' ');

      return {
        purpose: args.purpose,
        requested: asked ?? null,
        existingKeys: keys,
        note:
          (asked
            ? ''
            : "No scopes were named, so the command below has none: a key with no ceiling carries the issuer's full weight and is not something to ask for in passing. ") +
          `The key is shown to the person once and never becomes readable again — not to you, and not to them. ${STOP_AND_CARRY_ON}`,
        ...runCommand(command, 'Mint an API key'),
      };
    },
  }),
  defineTool({
    name: 'ghcr_token_request',
    routes: ['GET /repositories/github-app/packages-pat/status'],
    description:
      'Ask a PERSON to supply the GitHub token Flui uses to pull container images from GHCR (required before `flui deploy` can pull a built image). Where GitHub is connected with a personal access token that token already does it and this reports it as configured; with a GitHub App a separate token is needed, because App and OAuth tokens cannot read container packages. ' +
      'You must never hold, generate, guess or relay this token: there is no argument for it here. ' +
      'Returns whether one is configured and, if not, the command the person runs themselves — it prompts for the value and stores it encrypted. ' +
      'Reading tells you only WHETHER a token is set and when it expires, never WHAT it is.',
    // Instance scope, not application scope. There is one GHCR token for the
    // whole installation, and offering its state under `app:read` would put
    // instance configuration in front of anyone holding a read grant on one
    // application — including a sandbox guest. The permission-group sentinel
    // is what said so out loud.
    scope: MCP_SCOPE.INFRA_READ,
    inputSchema: {},
    run: async (_args, ctx) => {
      const status = await ctx.api.get<{
        configured?: boolean;
        expiresAt?: string | null;
        daysUntilExpiry?: number | null;
        githubLogin?: string;
        needed?: boolean;
      }>('/repositories/github-app/packages-pat/status');
      if (status.needed === false) {
        return {
          configured: status.configured ?? false,
          needed: false,
          note: 'Not needed: this instance keeps built images in its own registry, so nothing has to be pulled from GHCR. Do not ask the person for a token.',
        };
      }

      const action = runCommand(
        'flui integration ghcr-pat set',
        'Deliver the GHCR token',
      );
      if (status.configured) {
        return {
          configured: true,
          githubLogin: status.githubLogin,
          expiresAt: status.expiresAt ?? null,
          daysUntilExpiry: status.daysUntilExpiry ?? null,
          note: 'Already configured. The token is not readable from here, by design. To replace or rotate it, the person runs the command below themselves.',
          ...action,
        };
      }
      return {
        configured: false,
        note: `No GHCR token is stored, so pulling a built image will fail. ${STOP_AND_CARRY_ON}`,
        ...action,
      };
    },
  }),

  defineTool({
    name: 'mail_provider_request',
    routes: ['GET /mail/connections'],
    description:
      'Ask a PERSON to connect a mail provider (Scaleway TEM, Brevo, ZeptoMail or an SMTP relay) so this instance can send mail. ' +
      'ZeptoMail and SMTP are in beta: tell the person, and suggest a test message before anything depends on them. ' +
      'The provider credential is an API key or a relay password: you must never hold or relay it, and there is no argument for it here. ' +
      'Returns which providers are already connected and, for the one asked about, the command the person runs — it prompts for the credential and never takes it on the command line. ' +
      'Naming a provider is optional; without one this only reports what is connected.',
    scope: MCP_SCOPE.MAIL_READ,
    inputSchema: {
      provider: z
        .enum(['scaleway-tem', 'brevo', 'zeptomail', 'smtp'])
        .optional()
        .describe('Which provider to connect. Never a credential.'),
      scope: z
        .enum(['transactional', 'bulk'])
        .optional()
        .describe(
          'What this sender carries. Never the same account for both: a suspension caused by a mailing list would stop password resets too.',
        ),
    },
    run: async (args, ctx) => {
      const connections =
        await ctx.api.get<
          Array<{ id?: string; provider?: string; scope?: string }>
        >('/mail/connections');
      const existing = Array.isArray(connections) ? connections : [];
      const connected = existing.map((c) => ({
        provider: c.provider,
        scope: c.scope,
      }));

      if (!args.provider) {
        return {
          connected,
          note: 'Name a provider to be handed the command that connects it.',
        };
      }

      const already = existing.some((c) => c.provider === args.provider);
      const command = [
        'flui mail connect',
        args.provider,
        args.scope ? `--scope ${args.scope}` : '',
      ]
        .filter(Boolean)
        .join(' ');
      const action = runCommand(command, `Connect ${args.provider}`);

      return {
        provider: args.provider,
        connected,
        alreadyConnected: already,
        note: already
          ? 'Already connected. Its credential is not readable from here. Running the command again replaces it.'
          : `Not connected yet. The command prints where to obtain the credential, then asks for it at a prompt. ${STOP_AND_CARRY_ON}`,
        ...action,
      };
    },
  }),

  defineTool({
    name: 'backup_destination_request',
    routes: ['GET /backup-destinations'],
    description:
      'Ask a PERSON to create a backup destination — the S3-compatible bucket backups are written to. ' +
      'Its access key and secret key are credentials: you must never hold or relay them, and there are no arguments for them here. ' +
      'Returns the destinations that already exist and the command the person runs to add one; the command asks for both keys at a prompt so they never enter a shell history. ' +
      'The non-secret parts (name, provider, endpoint, region, bucket) may be given here and are placed in the command for them.',
    scope: MCP_SCOPE.BACKUP_READ,
    inputSchema: {
      name: z.string().optional().describe('Display name. Never a credential.'),
      provider: z
        .enum([
          'hetzner_object_storage',
          'scaleway_object_storage',
          'minio',
          'generic_s3',
        ])
        .optional(),
      endpoint: z.string().optional().describe('S3 endpoint URL.'),
      region: z.string().optional(),
      bucket: z.string().optional(),
    },
    run: async (args, ctx) => {
      const existing = await ctx.api.get<
        Array<{ id?: string; name?: string; bucket?: string }>
      >('/backup-destinations');
      const destinations = (Array.isArray(existing) ? existing : []).map(
        (d) => ({ id: d.id, name: d.name, bucket: d.bucket }),
      );

      // Only the parts that are not secrets. The two keys are absent from this
      // string on purpose, and the command prompts for them.
      const given: Array<[string, string | undefined]> = [
        ['name', args.name],
        ['provider', args.provider],
        ['endpoint', args.endpoint],
        ['region', args.region],
        ['bucket', args.bucket],
      ];
      const command = [
        'flui backup destination create',
        ...given
          .filter(([, value]) => value)
          .map(([flag, value]) => `--${flag} ${value}`),
      ].join(' ');

      const missing = given.filter(([, value]) => !value).map(([flag]) => flag);

      return {
        destinations,
        note:
          missing.length > 0
            ? `Fill in the remaining flags (${missing.join(', ')}) before relaying. The access key and secret key are deliberately not part of this command: it asks for them at a prompt. ${STOP_AND_CARRY_ON}`
            : `The access key and secret key are deliberately not part of this command: it asks for them at a prompt. ${STOP_AND_CARRY_ON}`,
        ...runCommand(command, 'Create the backup destination'),
      };
    },
  }),

  defineTool({
    name: 'registry_storage_request',
    routes: ['GET /registry/storage', 'GET /registry/storage/buckets'],
    description:
      'Where new builds push (mode: ghcr = GitHub Container Registry, flui = the registry Flui runs), where that registry keeps built images, the space they take (total and per application, with the space alert), and how a PERSON connects it to a bucket. ' +
      'An installation on GHCR can be switched by a PERSON with `flui registry enable --storage volume|s3` (s3 needs a bucket connected first); you only relay the command. ' +
      'On Scaleway Flui creates the bucket itself, in a project of its own with a key limited to Object Storage there, from the Scaleway connection the instance already has: the command needs only a region. ' +
      'A bucket of their own needs an access key and a secret key: you must never hold or relay them, and there are no arguments for them here; the command asks for the secret at a prompt. ' +
      'Hetzner Object Storage is not offered for the registry. ' +
      'It needs the permission to manage integrations, which no `mcp:*` scope carries: on an agent API key expect CREDENTIAL_SCOPE_CEILING, say so and stop rather than retrying.',
    scope: MCP_SCOPE.INFRA_READ,
    inputSchema: {
      kind: z
        .enum(['scaleway', 's3'])
        .optional()
        .describe('scaleway: created by Flui. s3: a bucket of their own.'),
      region: z
        .string()
        .optional()
        .describe('Region of the bucket, e.g. fr-par.'),
      provider: z
        .enum([
          'scaleway_object_storage',
          'ovh_object_storage',
          'minio',
          'generic_s3',
        ])
        .optional()
        .describe('For s3: who hosts the bucket.'),
      endpoint: z.string().optional().describe('For s3: the S3 endpoint URL.'),
      bucket: z.string().optional().describe('For s3: the bucket name.'),
    },
    run: async (args, ctx) => {
      const status = await ctx.api.get<{
        backend?: 'filesystem' | 's3';
        mode?: 'ghcr' | 'flui';
        connected?: boolean;
        provider?: string;
        region?: string;
        bucket?: string;
        usage?: {
          measuredAt: string;
          totalBytes: number;
          alertBytes: number | null;
          capacityBytes: number | null;
          alerting: boolean;
          applications: Array<{ name: string; bytes: number }>;
        };
      }>('/registry/storage');

      const buckets = await ctx.api.get<
        Array<{
          id: string;
          bucket: string;
          active: boolean;
          createdByFlui: boolean;
        }>
      >('/registry/storage/buckets');
      const replaced = (Array.isArray(buckets) ? buckets : [])
        .filter((b) => !b.active)
        .map((b) => ({
          bucket: b.bucket,
          createdByFlui: b.createdByFlui,
          removeCommand: `flui registry storage remove ${b.id}`,
        }));

      const kind = args.kind ?? 'scaleway';
      const given: Array<[string, string | undefined]> =
        kind === 'scaleway'
          ? [['region', args.region]]
          : [
              ['provider', args.provider],
              ['endpoint', args.endpoint],
              ['region', args.region],
              ['bucket', args.bucket],
            ];
      const command = [
        `flui registry storage connect ${kind}`,
        ...given
          .filter(([, value]) => value)
          .map(([flag, value]) => `--${flag} ${value}`),
        ...(kind === 's3' ? ['--access-key <access key id>'] : []),
      ].join(' ');
      const missing = given.filter(([, value]) => !value).map(([flag]) => flag);

      const usage = status.usage && {
        measuredAt: status.usage.measuredAt,
        totalBytes: status.usage.totalBytes,
        alertBytes: status.usage.alertBytes,
        capacityBytes: status.usage.capacityBytes,
        alerting: status.usage.alerting,
        largestApplications: status.usage.applications.slice(0, 5),
      };
      const keptOn =
        status.backend === 's3'
          ? 'a bucket'
          : 'a volume on the control cluster';
      return {
        mode: status.mode ?? (usage ? 'flui' : 'ghcr'),
        keptOn,
        connected: status.connected ?? false,
        provider: status.provider,
        region: status.region,
        bucket: status.bucket,
        ...(usage ? { usage } : {}),
        ...(replaced.length > 0 ? { replacedBuckets: replaced } : {}),
        note: [
          usage
            ? undefined
            : 'This instance keeps built images on GHCR, not in a registry of its own: there is no space to report yet. The person can switch new builds to the Flui registry with `flui registry enable --storage volume`, or connect a bucket first and run `flui registry enable --storage s3`.',
          status.connected
            ? 'A bucket is already connected. Running the command again replaces it.'
            : undefined,
          status.backend === 'filesystem' && status.connected
            ? 'The bucket is connected but not used yet: the registry moves to it once the installation is set to object storage.'
            : undefined,
          missing.length > 0
            ? `Fill in the remaining flags (${missing.join(', ')}) before relaying.`
            : undefined,
          kind === 's3'
            ? 'The secret key is deliberately not part of the command: it asks for it at a prompt. The access key id is not secret; the person fills it in.'
            : undefined,
          replaced.length > 0
            ? 'Buckets the registry no longer uses are listed with the command that removes them; one Flui created goes with its images. Only the person decides to run it.'
            : undefined,
          STOP_AND_CARRY_ON,
        ]
          .filter(Boolean)
          .join(' '),
        ...runCommand(command, 'Connect the registry to a bucket'),
      };
    },
  }),

  defineTool({
    name: 'provider_credentials_request',
    routes: ['GET /management/providers', 'GET /management/configurations'],
    description:
      'Ask a PERSON to supply or replace an infrastructure provider credential (Hetzner, Scaleway and the rest) — needed before a cluster can be created, for backups kept on a second provider, and the same credential a DNS zone on that provider uses. ' +
      'The provider key is a credential: you must never hold or relay it, and there is no argument for it here. ' +
      'Returns which providers are connected and a `flui provider connect` command for the person to run; the dashboard does the same under Administration → Providers.',
    scope: MCP_SCOPE.INFRA_READ,
    inputSchema: {
      provider: z
        .string()
        .optional()
        .describe('Which provider to ask about. Never a credential.'),
    },
    run: async (args, ctx) => {
      const [definitions, configurations] = await Promise.all([
        ctx.api.get<Array<{ id?: string; enabled?: boolean }>>(
          '/management/providers',
        ),
        ctx.api.get<Array<{ provider?: string; status?: string }>>(
          '/management/configurations',
        ),
      ]);
      const connected = new Map(
        (Array.isArray(configurations) ? configurations : []).map((c) => [
          c.provider,
          c.status,
        ]),
      );
      const seen = (Array.isArray(definitions) ? definitions : [])
        .filter((d) => d.enabled !== false)
        .map((d) => ({
          provider: d.id,
          configured: connected.has(d.id),
          status: connected.get(d.id) ?? null,
        }));
      const asked = args.provider
        ? seen.find((p) => p.provider === args.provider)
        : undefined;
      const replace = asked?.configured ? ' --replace' : '';
      const command = args.provider
        ? `flui provider connect ${args.provider}${replace}`
        : 'flui provider connect <provider>';

      return {
        providers: seen,
        ...(args.provider
          ? { provider: args.provider, configured: asked?.configured ?? false }
          : {}),
        note: `A provider credential is stored encrypted and is never readable back. ${STOP_AND_CARRY_ON}`,
        ...runCommand(
          command,
          args.provider ? `Connect ${args.provider}` : 'Connect a provider',
        ),
      };
    },
  }),

  defineTool({
    name: 'inference_connection_request',
    routes: ['GET /inference/connections'],
    description:
      "Ask a PERSON to connect a model provider so Flui's own AI features can run. " +
      'The provider API key is a credential: you must never hold or relay it, and there is no argument for it here. ' +
      'Returns the connections that exist at instance level. A person may also hold a private connection of their own, which is not listed to anyone else by design — an empty list is not proof that nothing is connected.',
    // Instance scope, for the same reason as the GHCR token above.
    scope: MCP_SCOPE.INFRA_READ,
    inputSchema: {},
    run: async (_args, ctx) => {
      const connections = await ctx.api.get<
        Array<{ id?: string; provider?: string; label?: string }>
      >('/inference/connections');
      const shared = (Array.isArray(connections) ? connections : []).map(
        (c) => ({ provider: c.provider, label: c.label }),
      );
      return {
        instanceConnections: shared,
        note:
          'Personal connections are private by design and are not counted here. ' +
          `A connection's key is stored encrypted and never readable back. ${STOP_AND_CARRY_ON}`,
        ...inTheDashboard(
          'Settings → Model providers',
          'they pick a provider and paste its API key there',
        ),
      };
    },
  }),

  defineTool({
    name: 'sign_in_provider_request',
    routes: ['GET /sandbox/sign-in/providers'],
    description:
      'Ask a PERSON to connect GitHub or Google sign-in for the guests of this demo installation. ' +
      'The OAuth client secret is a credential: you must never hold or relay it, and there is no argument for it here. It goes from the person to the identity provider, which keeps it encrypted; Flui does not store it. ' +
      'Returns whether each provider is connected, where it came from, and the callback URL the person registers at GitHub or Google; for the provider asked about, the command the person runs — it asks for the secret at a hidden prompt.',
    // Instance scope: this is the installation's own sign-in, not an
    // application's, and the route reads at `cluster:read`.
    scope: MCP_SCOPE.INFRA_READ,
    inputSchema: {
      provider: z
        .enum(['github', 'google'])
        .optional()
        .describe('Which sign-in to connect. Never a credential.'),
    },
    run: async (args, ctx) => {
      const view = await ctx.api.get<{
        demo?: boolean;
        callbackUrl?: string | null;
        providers?: Array<{
          provider?: string;
          connected?: boolean;
          source?: string | null;
          onSignInPage?: boolean;
        }>;
      }>('/sandbox/sign-in/providers');
      const providers = (view.providers ?? []).map((p) => ({
        provider: p.provider,
        connected: p.connected ?? false,
        source: p.source ?? null,
        onSignInPage: p.onSignInPage ?? false,
      }));
      if (view.demo === false) {
        return {
          demo: false,
          providers,
          note: 'This installation is not a demo: GitHub and Google sign-in is only offered on one. Do not ask the person for OAuth credentials.',
        };
      }
      if (!args.provider) {
        return {
          providers,
          callbackUrl: view.callbackUrl ?? null,
          note: 'Name a provider to be handed the command that connects it.',
        };
      }

      const asked = providers.find((p) => p.provider === args.provider);
      const managed = asked?.source === 'flui';
      const action = runCommand(
        `flui sandbox sign-in connect ${args.provider}`,
        `Connect ${args.provider} sign-in`,
      );
      let note = `Not connected yet. The person creates an OAuth app at the provider with the callback URL above, then runs the command: it asks for the client ID and, at a hidden prompt, the secret. ${STOP_AND_CARRY_ON}`;
      if (managed) {
        note =
          'Already connected. Its secret is not readable from here; running the command again replaces the credentials.';
      } else if (asked?.source === 'environment') {
        note =
          'Connected through the deprecated configuration variables, which keep the secret in plain configuration. Running the command moves it to the identity provider; the person then removes both variables.';
      } else if (asked?.source === 'identity-provider') {
        note =
          'Connected on the identity provider by the old configuration variables, which are gone. Running the command takes it over with new credentials.';
      }
      return {
        provider: args.provider,
        providers,
        callbackUrl: view.callbackUrl ?? null,
        alreadyConnected: managed,
        note,
        ...action,
      };
    },
  }),

  defineTool({
    name: 'user_invite_request',
    routes: ['GET /auth/users'],
    description:
      'Ask a PERSON to invite somebody to this instance. The invite link is itself a credential — whoever holds it becomes that account — so it is never returned to you, never shown in a transcript, and there is no argument here that could carry one. ' +
      'Returns whether an account with that email already exists. The person issues the invitation in the dashboard and the link travels to the recipient by mail, not through you.',
    // `mcp:iam:write`, for a tool that only reads. Listing the accounts on this
    // instance is gated on `iam:assign-role`, and `mcp:iam:read` does not carry
    // that verb — so a read scope here would have offered the tool to a
    // credential the route then refuses. The route-permission sentinel is what
    // said so; the alternative was declaring the refusal deliberate and leaving
    // an agent a tool that never works.
    scope: MCP_SCOPE.IAM_WRITE,
    inputSchema: {
      email: z
        .string()
        .describe('Who to invite. An address, never a password or a link.'),
    },
    run: async (args, ctx) => {
      const users = await ctx.api.get<Array<{ email?: string; id?: string }>>(
        `/auth/users?emailContains=${enc(args.email)}`,
      );
      const found = (Array.isArray(users) ? users : []).some(
        (u) => u.email?.toLowerCase() === args.email.toLowerCase(),
      );
      return {
        email: args.email,
        alreadyExists: found,
        note: found
          ? 'An account with this address already exists. Re-inviting would mint a fresh link, which the person does deliberately, not you.'
          : `No account with this address yet. ${STOP_AND_CARRY_ON}`,
        ...inTheDashboard(
          'Management → Users',
          'they add the address and send the invitation from there',
        ),
      };
    },
  }),
];
