import { HttpVerb, SandboxAllowRule } from './sandbox-fence-core';
import { SANDBOX_ALLOW_GIT } from './sandbox-fence-git';

/**
 * The guest's own account at the identity provider: its name, password and
 * second factors, which nobody but the guest can reach because no route
 * takes a user id. None of it is open to a visitor, who has no account yet; the
 * handler refuses a visitor's reads as well. Removing a linked GitHub or Google
 * sign-in is left out on purpose: a guest keeps the sign-in it entered with,
 * which the visitor upgrade and merge are built on.
 */
const SANDBOX_ALLOW_ACCOUNT: SandboxAllowRule[] = [
  {
    verbs: ['GET'],
    pattern: '/account',
    why: 'See your own profile and how your account signs in.',
  },
  {
    verbs: ['PUT'],
    pattern: '/account/profile',
    why: 'Change your own name.',
  },
  {
    verbs: ['GET'],
    pattern: '/account/password-policy',
    why: 'Read what a new password must contain.',
  },
  {
    verbs: ['POST'],
    pattern: '/account/password',
    why: 'Change your own password.',
  },
  {
    verbs: ['POST', 'DELETE'],
    pattern: '/account/totp',
    why: 'Set up or remove your own authenticator app.',
  },
  {
    verbs: ['POST'],
    pattern: '/account/totp/verify',
    why: 'Confirm your own authenticator app.',
  },
  {
    verbs: ['POST'],
    pattern: '/account/devices',
    why: 'Add your own device as the second step of your sign-in.',
  },
  {
    verbs: ['POST'],
    pattern: '/account/devices/confirm',
    why: 'Go on adding it once signed in again.',
  },
  {
    verbs: ['DELETE'],
    pattern: '/account/passkeys/:id',
    why: 'Remove one of your own passkeys.',
  },
  {
    verbs: ['DELETE'],
    pattern: '/account/security-keys/:id',
    why: 'Remove one of your own security keys.',
  },
  {
    verbs: ['GET', 'DELETE'],
    pattern: '/account/sessions',
    why: 'See the browsers signed in to your own account, and sign the others out.',
  },
  {
    verbs: ['DELETE'],
    pattern: '/account/sessions/:id',
    why: 'Sign one of your own browsers out.',
  },
  {
    verbs: ['GET', 'PUT', 'DELETE'],
    pattern: '/account/notifications',
    why: 'Be told on your own browser what is new in your Inbox.',
  },
  {
    verbs: ['GET'],
    pattern: '/account/notifications/choices',
    why: 'See which of your own applications and projects you chose to hear about.',
  },
  {
    verbs: ['GET', 'PUT', 'DELETE'],
    pattern: '/account/notifications/choices/:about/:id',
    why: 'Choose what your own devices tell you about one of them.',
  },
  {
    verbs: ['GET'],
    pattern: '/account/emails',
    why: 'See what you are emailed about.',
  },
  {
    verbs: ['PUT'],
    pattern: '/account/emails/:topic',
    why: 'Stop one kind of email to yourself, or get it again.',
  },
  {
    verbs: ['GET'],
    pattern: '/account/notifications/topics',
    why: 'See what reaches you besides your own Inbox.',
  },
  {
    verbs: ['PUT'],
    pattern: '/account/notifications/topics/:topic',
    why: 'Turn one kind of news on or off for your own devices.',
  },
  {
    verbs: ['PUT'],
    pattern: '/account/notifications/solved',
    why: 'Choose how you hear that a problem of yours is over.',
  },
  {
    verbs: ['POST'],
    pattern: '/account/notifications/test',
    why: 'Send one notification to your own browser.',
  },
  {
    verbs: ['DELETE'],
    pattern: '/account/notifications/:sessionId',
    why: 'Stop notifications on another of your own browsers.',
  },
  {
    verbs: ['GET'],
    pattern: '/inbox',
    why: 'What you have to know or answer about your own work.',
  },
  {
    verbs: ['GET'],
    pattern: '/inbox/counts',
    why: 'How much of it you have not read.',
  },
  {
    verbs: ['POST'],
    pattern: '/inbox/read',
    why: 'Mark your own notices as read.',
  },
  {
    verbs: ['POST'],
    pattern: '/inbox/archive',
    why: 'Put your own notices away.',
  },
  {
    verbs: ['POST'],
    pattern: '/inbox/unarchive',
    why: 'Bring your own notices back.',
  },
  {
    verbs: ['GET', 'DELETE'],
    pattern: '/inbox/:id',
    why: 'Open or delete one of your own notices.',
  },
];

/**
 * What is the guest's own, with no difference from a paying instance.
 *
 * Their applications and databases, the catalogue they install from, the logs
 * and metrics of what they are running, and the handful of calls the interface
 * needs before it can render anything at all. This is the half of the demo that
 * is not a demo: it is the product.
 *
 * Per-application routes are listed as `**` on purpose: each one already passes
 * AppAccessGuard or AppOwnershipGuard, so a guest reaching them can only reach
 * its own application. The fence removes whole areas; ownership does the rest.
 */
export const SANDBOX_ALLOW_OWN: SandboxAllowRule[] = [
  {
    verbs: ['GET'],
    pattern: '/auth/me',
    why: 'Know who you are signed in as.',
  },
  {
    // The dashboard trades the guest's own token for the session cookie that
    // live updates, streams and downloads read; it grants nothing the token
    // does not already carry.
    verbs: ['POST'],
    pattern: '/auth/oidc-session',
    why: 'Keep your own sign-in as the cookie live updates and downloads use.',
    visitor: true,
  },
  {
    // `/me/...`, not `/iam/me/...`: MeController is mounted at the root even
    // though it lives in the IAM module, and the earlier pattern matched no
    // route at all — which refused a guest the two calls the sidebar and every
    // permission check in the interface depend on.
    verbs: ['GET'],
    pattern: '/me/**',
    why: 'Resolve which parts of the interface to show.',
  },
  { verbs: ['GET'], pattern: '/version', why: 'Show the platform version.' },
  { verbs: ['GET'], pattern: '/health/**', why: 'Liveness of the instance.' },
  {
    // The interface is built on the cluster list: without it, it has nothing to
    // ask for applications and shows a guest zero of everything it owns. What
    // comes back is projected to this tenancy's own cluster, with machine names
    // and addresses removed — see SANDBOX_PROJECTIONS.
    verbs: ['GET'],
    pattern: '/infrastructure/clusters',
    why: 'See the cluster your tenancy runs on.',
  },
  {
    // Answers for the whole instance, so it is projected to the projects that
    // hold an application of the guest's own.
    verbs: ['GET'],
    pattern: '/projects',
    why: 'Group your own workloads.',
  },
  {
    verbs: ['GET'],
    pattern: '/clusters/:clusterId/applications',
    why: 'List the applications you own.',
  },
  {
    // Filtered by ownership like the listings: a notice is only ever about a
    // cluster that runs an application the caller may read.
    verbs: ['GET'],
    pattern: '/maintenance/notices',
    why: 'See what the next maintenance window will do to your applications.',
  },
  {
    // The shape the interface and the CLI actually render from — composed
    // installs collapsed into one entry. Allowing only the flat listing above
    // left every workload screen empty while the API answered 200 to a route
    // nothing calls. It filters by ownership exactly as the flat one does.
    verbs: ['GET'],
    pattern: '/clusters/:clusterId/applications/grouped',
    why: 'List the applications you own, stacks collapsed.',
  },
  {
    verbs: ['POST'],
    pattern: '/clusters/:clusterId/applications',
    why: 'Create an application of your own.',
  },
  {
    verbs: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
    pattern: '/applications/:id/**',
    why: 'Operate your own application — logs, metrics, deploys, its database console.',
  },
  {
    // DELETE is here on purpose. The tenancy is a fixed quota: removing what
    // you no longer need is how you make room for the next thing, so refusing
    // it would have made the trial smaller the longer someone used it.
    // Ownership is still decided by AppAccessGuard, which asks for
    // `app:delete` on that one application.
    verbs: ['GET', 'PATCH', 'DELETE'],
    pattern: '/applications/:id',
    why: 'Read, change and delete your own application.',
  },
  {
    // The same room-making for an application installed from the catalogue,
    // which the dashboard and the CLI remove as one install. The route asks
    // for `app:delete` on every application of the install, so a guest
    // removes their own install and no one else's.
    verbs: ['DELETE'],
    pattern: '/catalog/installs/:id',
    why: 'Remove an application you installed from the catalogue, to make room.',
  },
  {
    // The denied-areas copy already promised these ("your application's own
    // variables are yours to edit") while the fence refused them. Both verbs now
    // pass AppAccessGuard, so a guest reaches its own application and no other.
    verbs: ['GET', 'PUT'],
    pattern: '/variables/applications/:appId',
    why: 'Read and change the variables of your own application.',
  },
  {
    verbs: ['GET'],
    pattern: '/logs',
    why: 'Read what your own applications wrote, in one list.',
  },
  {
    verbs: ['GET'],
    pattern: '/logs/overview',
    why: 'See how much each of your applications wrote, and when.',
  },
  {
    verbs: ['GET'],
    pattern: '/logs/events',
    why: 'See the problems and the changes of your applications next to their lines.',
  },
  {
    verbs: ['GET'],
    pattern: '/observability/applications/:id/logs',
    why: 'Read logs selected from an application you may access.',
  },
  {
    verbs: ['GET'],
    pattern: '/observability/applications/:id/logs/volume',
    why: 'Chart log volume for an application you may access.',
  },
  {
    verbs: ['GET'],
    pattern: '/observability/applications/:id/metrics',
    why: 'Read resource metrics for an application you may access.',
  },
  {
    verbs: ['GET'],
    pattern: '/observability/applications/:id/metrics/history',
    why: 'Chart resource metrics for an application you may access.',
  },
  {
    verbs: ['GET'],
    pattern: '/observability/applications/:id/traffic',
    why: 'Read traffic metrics for an application you may access.',
  },
  {
    verbs: ['GET'],
    pattern: '/observability/applications/:id/traffic/history',
    why: 'Chart traffic metrics for an application you may access.',
  },
  {
    verbs: ['GET'],
    pattern: '/observability/applications/:id/alerts',
    why: 'Read alerts for an application you may access.',
  },
  {
    verbs: ['GET'],
    pattern: '/observability/applications/:appId/health-checks',
    why: 'Read how the health checks of an application you may access are answering.',
  },
  {
    verbs: ['GET'],
    pattern: '/observability/applications/:appId/capacity-advice',
    why: 'Read whether an application you may access needs more copies or a node.',
  },
  {
    verbs: ['GET'],
    pattern: '/observability/clusters/:clusterId/applications/metrics',
    why: 'Read metrics filtered to applications you may access.',
  },
  {
    verbs: ['GET'],
    pattern: '/observability/clusters/:clusterId/applications/metrics/history',
    why: 'Chart metrics filtered to applications you may access.',
  },
  {
    verbs: ['GET'],
    pattern: '/observability/clusters/:clusterId/traffic',
    why: 'Read traffic filtered to applications you may access.',
  },
  {
    // Already reachable, and by anybody: the listing is `@Public()`, so the
    // fence never sees a user on it and never had a verdict to give. Named
    // here so the list stops disagreeing with the instance — the same list is
    // served to a guest as "what is available here", and a route it can call
    // but the list calls closed is the list lying. It grants nothing: the
    // detail route beside it is not public, and stays shut.
    verbs: ['GET'],
    pattern: '/templates',
    why: 'Browse the starting points you can deploy from.',
  },
  ...[
    '/catalog/:slug',
    '/catalog/:slug/yaml',
    '/catalog/:slug/clients',
    '/catalog/building-blocks',
    '/catalog/building-blocks/:slug/reusable-instances',
    '/catalog/clusters/:clusterId/capabilities',
    '/catalog/installs/:id',
  ].map((pattern) => ({
    // Named one by one: a wildcard here admitted every read added under
    // `/catalog` later, whoever it was meant for.
    verbs: ['GET'] as HttpVerb[],
    pattern,
    why: 'Browse what you can install.',
  })),
  { verbs: ['GET'], pattern: '/catalog', why: 'Browse what you can install.' },
  {
    verbs: ['POST'],
    pattern: '/catalog/:slug/install',
    why: 'Install a catalog application into your own tenancy.',
  },
  {
    // The door for an image of one's own: what `flui deploy` sends for a
    // manifest that names an image. The definition is private to the guest, and
    // it goes through the same room and capacity checks as a catalog install.
    verbs: ['POST'],
    pattern: '/catalog/install-from-yaml',
    why: 'Deploy an image of your own from a flui.yaml.',
  },
  {
    // Answered from the guest's own space, never the cluster's machines: the
    // wizard asks it before installing, to say whether the app fits.
    verbs: ['POST'],
    pattern: '/catalog/:slug/capacity-preview',
    why: 'See whether an application fits your trial space before you install it.',
  },
  {
    // A POST that touches nothing: it reads a manifest out of the request and
    // answers whether it is well formed. Closed, it made an agent worse than a
    // text editor — the only way to find out whether a `flui.yaml` was valid
    // was to try to deploy it.
    verbs: ['POST'],
    pattern: '/catalog/validate',
    why: 'Check a manifest before you deploy it.',
    visitor: true,
  },
  {
    // "Is there room?", asked before installing rather than discovered by the
    // install failing. Already projected to the tenancy's own cluster.
    verbs: ['GET'],
    pattern: '/infrastructure/clusters/:clusterId/resource-availability',
    why: 'See whether your cluster has room for what you are about to install.',
  },
  {
    // "You started" is now the route's own rule, not a hope of this list: the
    // handler refuses an operation whose owner is not the caller. The fence
    // used to be the only thing in the path, and it matched any id.
    verbs: ['GET'],
    pattern: '/infrastructure/operations/:id',
    why: 'Follow the progress of something you started.',
  },
  {
    // Named one by one, not `/sandbox/**`. The wildcard also opened
    // `/sandbox/capacity` — the shape of the instance — and
    // `/sandbox/tenancies`, which is every other guest's namespace: neither is
    // what the `why` below promises, and only `sandbox:operate` was stopping
    // them, one gate where the model wants two. Listed by name, a route added
    // under `/sandbox` later is closed until someone decides otherwise, which
    // is exactly how those two ended up inside.
    verbs: ['GET'],
    pattern: '/sandbox/limits',
    why: 'Read what is disabled here, and why.',
  },
  {
    verbs: ['GET'],
    pattern: '/sandbox/session',
    why: 'Read your own area: how long you have left.',
  },
  {
    verbs: ['GET'],
    pattern: '/sandbox/space',
    why: 'Read your own space: what it may use, what it uses, and where it runs.',
  },
  {
    verbs: ['GET'],
    pattern: '/sandbox/space/vulnerabilities',
    why: 'Read the known vulnerabilities of the images your own space runs.',
  },
  {
    verbs: ['GET'],
    pattern: '/sandbox/space/estimate',
    why: 'Read what your applications would cost on a Flui of your own.',
  },
  {
    verbs: ['POST'],
    pattern: '/sandbox/keep',
    why: 'Keep the applications in your own area for longer.',
  },
  {
    verbs: ['POST'],
    pattern: '/sandbox/wake',
    why: 'Start your applications again after your space slept.',
  },
  {
    verbs: ['POST'],
    pattern: '/sandbox/trials/invitations/redeem',
    why: 'Take up the trial your invitation link was sent for, whatever address you signed in with.',
  },
  {
    verbs: ['POST'],
    pattern: '/sandbox/visitor/**',
    why: 'Turn your visit into an account of your own.',
    visitor: true,
  },
  {
    verbs: ['GET'],
    pattern: '/sandbox/visitor/upgrade/providers',
    why: 'See which sign-ins your visit can become an account with.',
  },
  {
    // Connecting a coding agent, which is the thing the trial exists to show.
    // The key it mints is worth strictly less than the person minting it —
    // `api-key-scopes.ts` refuses any scope whose permission the issuer does
    // not hold, and a guest holds only its own applications — and every call
    // the agent then makes arrives back here, at this same list, as the guest.
    verbs: ['GET'],
    pattern: '/auth/api-key-groups',
    why: 'Read what you would be handing an agent, before you hand it over.',
  },
  {
    verbs: ['POST'],
    pattern: '/auth/api-keys',
    why: 'Give a coding agent a credential of your own to deploy with.',
    visitor: true,
  },
  {
    // The other half of the consent. Minting was open and revoking was not, so
    // the only way to switch an agent off was to wait for the tenancy to die.
    // Neither route hands over anybody else's key: the listing selects on the
    // caller's own id and the revoke matches on it too.
    verbs: ['GET'],
    pattern: '/auth/api-keys',
    why: 'See which agents you have given a key to.',
  },
  {
    verbs: ['DELETE'],
    pattern: '/auth/api-keys/:id',
    why: 'Switch off an agent you connected.',
    visitor: true,
  },
  {
    /**
     * Asking the assistant something, and only by the door that thinks first.
     *
     * `/assistant/v1/agent` routes every fresh turn through the on-topic guard
     * before it spends a real turn, which is what stops a demo from being a
     * free language model with a cloud console attached.
     * `/assistant/v1/chat/completions` is deliberately absent: it is the raw
     * pass-through, and a visitor does not need it to be shown what the
     * assistant is for.
     *
     * What it may then *do* is not decided here and does not need to be: every
     * tool it runs arrives back at this same list as the guest, and anything it
     * proposes to change meets the action cycle, which asks the person before
     * the model's arguments become an action.
     */
    verbs: ['POST'],
    pattern: '/assistant/v1/agent',
    why: 'Ask the assistant, and let it act inside these same limits.',
    visitor: true,
  },
  {
    verbs: ['POST'],
    pattern: '/assistant/v1/agent/stream',
    why: 'The same, answered as it is written.',
    visitor: true,
  },
  {
    verbs: ['GET', 'POST', 'DELETE'],
    pattern: '/assistant/v1/conversations',
    why: 'Keep your chats with the assistant and find them on another device.',
  },
  {
    verbs: ['GET', 'DELETE'],
    pattern: '/assistant/v1/conversations/:id',
    why: 'Pick up one of your chats, or delete it.',
  },
  {
    // What is left of the share this area came with. Its own, and read-only:
    // a ring on the screen is the only form in which "tokens" means anything
    // to somebody who did not come here to learn what a token is.
    verbs: ['GET'],
    pattern: '/assistant/v1/usage',
    why: 'See how much of this area’s assistant time is left.',
  },
  {
    /**
     * What the agent reads first, and without which the rest of this block is
     * a key to a door nobody described.
     *
     * `get_started` is the tool the registry calls "how an agent learns to
     * operate Flui at all", and its own description tells a model to call it
     * before anything else. It routes here — so with this line missing the
     * fence marked it `closed`, the tool was hidden from a guest's agent by
     * the visibility rule, and an agent that got a credential anyway arrived
     * with no idea how work is done on the other end.
     *
     * Safe to open, and not as a judgement call: the payload takes two facts
     * about the installation — the MCP endpoint and the API base — and nothing
     * per-credential. No key, no name, no scope list. It is the same document
     * for everyone, which is why the REST route already asks no permission.
     */
    verbs: ['GET'],
    pattern: '/auth/agent-skill',
    why: 'Read how work is done here, which is the first thing your agent asks.',
  },
  {
    // The other half of that one tool: the agent saying it has read them. It
    // writes nothing but a timestamp against the credential the guest minted,
    // and it is what makes "the agent you connected is alive" true on their own
    // screen rather than a guess.
    verbs: ['POST'],
    pattern: '/auth/agent-skill/check-in',
    why: 'Let your agent report that it has read them.',
    visitor: true,
  },
  {
    // Where the agent then speaks. Without it the credential above executes
    // nothing: the fence would refuse the agent at the door, and the failure
    // would arrive after the consent instead of before it. It opens no data of
    // its own — every tool behind it calls the API over HTTP as the guest, so
    // each call is matched against this same list a second time.
    verbs: ['POST'],
    pattern: '/mcp',
    why: 'Let the agent you connected act for you, inside these same limits.',
    visitor: true,
  },
  {
    // Answering your own agent's request. Without these lines the guest sees
    // the request and cannot say yes: deciding is a *write*, so the read-only
    // third state of a section does not reach it, and the trial stops at the
    // first thing the agent tries to do. Every row is filtered by owner, so
    // this opens nobody else's queue.
    verbs: ['GET'],
    pattern: '/agent/proposals',
    why: 'See what your agent is asking you to allow.',
  },
  {
    verbs: ['GET'],
    pattern: '/agent/proposals/:id',
    why: 'Read one request, and what allowing it always would concede.',
  },
  {
    verbs: ['POST'],
    pattern: '/agent/proposals/:id/decide',
    why: 'Answer your own agent: once, always, or no.',
  },
  {
    verbs: ['POST'],
    pattern: '/agent/proposals/:id/check',
    why: 'Look again at the result of something you allowed.',
  },
  {
    verbs: ['POST'],
    pattern: '/agent/proposals/:id/settle',
    why: 'Close something you allowed whose result Flui could not read.',
  },
  {
    verbs: ['GET'],
    pattern: '/agent/concessions',
    why: 'See what your agent may already do without asking.',
  },
  {
    verbs: ['GET'],
    pattern: '/agent/concessions/:id/operations',
    why: 'See what is still running under a permission before taking it back.',
  },
  {
    verbs: ['DELETE'],
    pattern: '/agent/concessions/:id',
    why: 'Take a standing permission back, and ask what it started to stop.',
  },
  {
    // The third question the panel asks, and the half of the consent that was
    // missing. A guest could answer an agent and could take a permission back,
    // and could not see what either produced — so a revoke was a change of mind
    // rather than a decision. The register is what makes it the second one.
    //
    // It opens nobody else's queue for the same reason the six rules above do
    // not: the handler resolves how far the caller reaches before it builds a
    // filter, and a caller without `iam:read-access` — which a guest holds no
    // section to acquire — is pinned to its own rows. Naming somebody else's
    // `userId` answers an empty page, never a refusal.
    //
    // `full`, not `read-only`. The level is printed as a standing caption on a
    // section, and "you can look here but not change it" would name a limit
    // that does not exist: the register has no write route for anybody. It is
    // written by the act, never by a caller, so a guest is not one step behind
    // a paying instance here — it is in exactly the same place.
    verbs: ['GET'],
    pattern: '/agent/activity',
    why: 'See what the agent you connected has actually done.',
  },
  {
    // Named on its own even though the `:id` rule below would match it. Nest
    // declares it first for the same reason — the other way round the path is
    // parsed as an id — and a rule somebody can find by reading this list is
    // worth more than one inferred from a wildcard. Both are `full`, so which
    // one `sandboxLevelOf` picks carries no meaning.
    verbs: ['GET'],
    pattern: '/agent/activity/identities',
    why: 'See which of your credentials has acted, and when each last did.',
  },
  {
    verbs: ['GET'],
    pattern: '/agent/activity/:id',
    why: 'Read one call your agent made, and the operation it started.',
  },
  ...SANDBOX_ALLOW_ACCOUNT,
  ...SANDBOX_ALLOW_GIT,
];
