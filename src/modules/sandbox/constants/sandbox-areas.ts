/**
 * Every area of the product, and how much of it a guest gets.
 *
 * This is copy for a visitor, not authorization data — the rules that actually
 * decide anything are in `sandbox-fence-own|shown|example.ts`, and these two
 * must be kept saying the same thing. It lives on its own because it is edited
 * for a different reason: a fence rule changes when a route changes, this
 * changes when the explanation reads badly.
 *
 * Served from the API rather than hard-coded in the browser: the CLI and an
 * agent holding the guest's credential must be told the same thing the screen
 * says. `key` is the stable handle the interface matches on; the wording above
 * it may change freely.
 */
import { SHOWCASE_BANNER } from '../../applications/constants/showcase-banner';
import { SandboxLevel } from './sandbox-fence-core';

export interface SandboxArea {
  key: string;
  area: string;
  /** What a visitor without an account gets. */
  level: SandboxLevel;
  why: string;
  /** What a signed-in guest gets, when it is not the visitor's. */
  guestLevel?: SandboxLevel;
  /** Why, in the guest's terms, when it differs from `why`. */
  guestWhy?: string;
}

export const SANDBOX_AREAS: SandboxArea[] = [
  {
    key: 'workloads',
    area: 'Your applications, databases and tools',
    level: 'full',
    why: 'Yours to deploy, scale, read and delete, exactly as on your own instance.',
  },
  {
    // A section of its own on the workload page, under its own heading, rather
    // than rows mixed in among the guest's with a label to tell them apart.
    // A per-row label is a thin defence: something the visitor did not create,
    // shown among the things they did, reads as the leftovers of another guest.
    // A heading says it once, for the whole group, before the first row is read.
    //
    // Each application still carries `showcase: true` and `readOnly: true`: the
    // grouping is the interface's, the facts are the API's.
    //
    // The sentence is the showcase's own, imported rather than restated, so the
    // showcase and the list of limits cannot end up promising different things.
    key: 'showcase',
    area: 'The applications Flui runs here',
    level: 'read-only',
    why: SHOWCASE_BANNER,
    guestLevel: 'closed',
    guestWhy:
      'The showcase is for visitors looking around. In your trial, what you see is your own.',
  },
  {
    key: 'catalog',
    area: 'The app catalogue',
    level: 'full',
    why: 'Install anything from it into your own space.',
  },
  {
    key: 'repositories',
    area: 'Building from your own git repository',
    level: 'full',
    why: 'Install Flui\u2019s GitHub App on your account or an organisation, choose the repositories it may see, and deploy from them: Flui writes the build workflow into the repository and keeps the images on this instance, so there is no token to paste. When your trial ends Flui forgets its GitHub sign-in and removes itself from your own account; an organisation keeps it until you remove it there, and the workflow file stays in your repository.',
  },
  {
    key: 'cluster',
    area: 'The cluster you are on',
    level: 'read-only',
    why: 'You can see how many nodes there are and how they are doing. It is shared, so changing one changes it for every guest on it.',
    guestLevel: 'not-in-trial',
    guestWhy:
      'The cluster is shared with other guests, so its machines, load and versions belong to the installation. Your space shows what you use of it.',
  },
  {
    key: 'certificates',
    area: 'Certificates and endpoints',
    level: 'read-only',
    why: 'Your applications get a real certificate on a real name — you can watch it happen. Pointing a domain you own at a machine you share is a door we keep shut.',
  },
  {
    key: 'providers',
    area: 'Cloud providers, servers and networks',
    level: 'stand-in',
    why: 'An example account: every provider Flui supports, one connected with its servers and network. Walk through connecting any of them; nothing is sent.',
    guestLevel: 'not-in-trial',
    guestWhy:
      'The provider accounts, servers and networks belong to the installation.',
  },
  {
    key: 'firewall',
    area: 'Firewalls',
    level: 'stand-in',
    why: 'One rule on a shared machine is a rule for everybody on it, so these are example rules on example machines.',
    guestLevel: 'not-in-trial',
    guestWhy:
      'Firewall rules protect the whole installation, and the other guests on it.',
  },
  {
    key: 'storage',
    area: 'Cluster storage',
    level: 'stand-in',
    why: 'The real volume holds every guest\u2019s data, so this is an example cluster\u2019s: its disk, the claims on it and one left behind by a deleted application.',
    guestLevel: 'not-in-trial',
    guestWhy:
      'The cluster\u2019s disks hold every guest\u2019s data. Your own volumes are on your applications\u2019 pages.',
  },
  {
    key: 'pricing',
    area: 'What a cluster costs',
    level: 'stand-in',
    why: 'The real bill is the operator\u2019s. This is an example month for the example machines and a volume, priced the way Flui prices your own.',
    guestLevel: 'not-in-trial',
    guestWhy:
      'The bill is the installation\u2019s. Your space shows what you use.',
  },
  {
    key: 'scaling',
    area: 'Scaling',
    level: 'stand-in',
    why: 'Adding and removing nodes is the instance\u2019s decision, so this is an example group with its own limits, costs and history of decisions.',
    guestLevel: 'not-in-trial',
    guestWhy:
      'Adding and removing machines is the installation\u2019s decision, taken for every guest at once.',
  },
  {
    key: 'topology',
    area: 'Topology',
    level: 'stand-in',
    why: 'The real map is the operator\u2019s whole fleet, so this is an example company\u2019s: five clusters, their servers and the apps on them, changing live.',
    guestLevel: 'full',
    guestWhy:
      'Your applications and how they connect. The machines under them belong to the installation.',
  },
  {
    key: 'dns-zones',
    area: 'DNS zones and custom domains',
    level: 'stand-in',
    why: 'The zone belongs to the instance, not to a tenancy. This is an example one — your applications still get a real name with a real certificate.',
    guestLevel: 'not-in-trial',
    guestWhy:
      'The zones belong to the installation. Your applications still get a real name with a real certificate.',
  },
  {
    key: 'backups',
    area: 'Backups, snapshots and restores',
    level: 'stand-in',
    why: 'Everything here is deleted in 24 hours by design, so there is nothing to protect. These are example schedules and runs.',
    guestLevel: 'not-in-trial',
    guestWhy:
      'Backups are kept in the installation\u2019s own storage, for everybody on it.',
  },
  {
    key: 'access',
    area: 'Access — users, roles and grants',
    level: 'stand-in',
    why: 'The real list here is the other guests and the operator, which is nobody\u2019s business but theirs. This is an example organisation, so you can see how access is actually handed out.',
    guestLevel: 'not-in-trial',
    guestWhy:
      'The people and roles here are the installation\u2019s and the other guests\u2019.',
  },
  {
    key: 'keys',
    area: 'SSH keys',
    level: 'closed',
    why: 'A key into a machine you share is a key into everybody\u2019s. None is shown here, not even an invented one.',
  },
  {
    // The one credential a guest may mint, and the reason the trial has an
    // agent at all. It is worth no more than the guest: every scope it can
    // carry is checked against the permissions the guest itself holds, and
    // every call the agent makes is fenced exactly as the guest's own are.
    key: 'agent-keys',
    area: 'Connecting a coding agent',
    level: 'full',
    // The address is in the copy on purpose: it is the one thing a guest has to
    // type into their own editor, and until the key screen exists there is
    // nowhere else it is written down. The stdio bridge is for clients that
    // cannot speak streamable HTTP; it reads the same key out of FLUI_MCP_KEY.
    why: 'Hand an agent a key of your own and let it deploy and operate your applications, with the same limits you have here. Point it at POST /api/v1/mcp on this instance with an `Authorization: Bearer <your key>` header, and switch it off again by revoking the key.',
  },
  {
    key: 'account',
    area: 'Your own account',
    level: 'full',
    why: 'Change your name and password, set up an authenticator app and sign out of other sessions. The GitHub or Google sign-in you entered with stays linked for the whole trial.',
  },
  {
    key: 'platform-config',
    area: 'Cluster-wide variables and secrets',
    level: 'stand-in',
    why: "The real ones belong to the platform, not to a tenancy, so this shows an example organisation's sets: values for ordinary settings, only the names of sensitive ones. Your application's own variables are yours to edit.",
    guestLevel: 'not-in-trial',
    guestWhy:
      'These are the platform\u2019s own settings. Your applications\u2019 variables are on their pages.',
  },
  {
    // Two different things under one word, and the copy used to name only the
    // second. Per-application routes and their policies are reached through
    // `/applications/:id/gateway/**`, which the fence opens: a guest adds a
    // route on its own application and rate-limits it, and that was true while
    // this line said `closed`. What is shut is the cluster-wide view — every
    // route on the machine, whoever owns it.
    key: 'gateway',
    area: 'Gateway routes and policies',
    level: 'full',
    why: 'The routes of your own applications are yours to add, protect and remove \u2014 under the subdomain this sandbox serves you from, and never on a name somebody else is already answering for. The cluster-wide list of everybody\u2019s routes is not shown.',
  },
  {
    key: 'migrations',
    area: 'Migrations between clusters',
    level: 'read-only',
    why: 'Moving a workload to another cluster needs a second cluster of your own, which a trial does not have. What is recorded here is shown as it is.',
    guestLevel: 'not-in-trial',
    guestWhy:
      'Moving your applications to a Flui of your own is on its way; a trial has one space to move from.',
  },
  {
    key: 'mail',
    area: 'Mail',
    level: 'stand-in',
    why: 'The real one shows recipients \u2014 other people\u2019s addresses. This is an example account with its own traffic, domain proofs and bounces.',
    guestLevel: 'not-in-trial',
    guestWhy:
      'Mail goes out from the installation\u2019s own accounts, to other people\u2019s addresses.',
  },
  {
    key: 'models',
    area: 'Inference providers and models',
    level: 'stand-in',
    why: 'Which models the platform talks to, on an example account. No key value is ever shown.',
    guestLevel: 'not-in-trial',
    guestWhy:
      'The models are the installation\u2019s. The assistant is yours to use, on a share of them.',
  },
  {
    // Bounded rather than switched off: asking costs inference the instance
    // pays for, so the cost is counted and capped per area. The model is the
    // instance's choice and not the guest's, on every route including the API.
    key: 'assistant',
    area: 'The assistant',
    level: 'full',
    why: 'Ask it, and let it act inside these same limits. It runs on the instance’s own model and this area comes with a share of it; your own coding agent can carry on over MCP, on your account.',
  },
  {
    // Read by a person on the screen and by their agent through the MCP tool,
    // which is why the wording says "and your agent" out loud: the same notes
    // travel to both, and a visitor who did not know that would be surprised
    // by an agent quoting the house rules back at them.
    key: 'operating-context',
    area: 'How this installation is run',
    level: 'read-only',
    why: 'The notes the operators wrote about how things are done here — the platform’s and this cluster’s. You and your agent can read them; writing one belongs to whoever runs the instance.',
  },
  {
    key: 'credentials',
    area: 'Credentials, kubeconfig and secret values',
    level: 'closed',
    why: 'No value is ever shown here, not even an invented one.',
  },
  // Sections the fence opens to nobody in the sandbox. Listed so that a signed-in
  // guest is told why, in the same words on the screen, the CLI and an agent.
  {
    key: 'live',
    area: 'The installation right now',
    level: 'closed',
    why: 'Nodes, requests and alerts of the whole installation.',
    guestLevel: 'not-in-trial',
    guestWhy:
      'This reads the whole installation at once: its machines, every guest\u2019s traffic and its alerts. Your applications\u2019 own pages show theirs.',
  },
  {
    key: 'security',
    area: 'Security of the installation',
    level: 'closed',
    why: 'Open ports, nodes and vulnerabilities of the whole installation.',
    guestLevel: 'not-in-trial',
    guestWhy:
      'It lists the installation\u2019s open ports, machines and vulnerabilities, which nobody outside should read.',
  },
  {
    key: 'updates',
    area: 'Updates of the platform',
    level: 'closed',
    why: 'Updating the platform is the operator\u2019s.',
    guestLevel: 'not-in-trial',
    guestWhy: 'Updating Flui itself is done by whoever runs the installation.',
  },
  {
    key: 'costs',
    area: 'What the installation costs',
    level: 'closed',
    why: 'The bill is the operator\u2019s.',
    guestLevel: 'not-in-trial',
    guestWhy:
      'The bill is the installation\u2019s. Your space shows what you use.',
  },
  {
    key: 'system-apps',
    area: 'The platform\u2019s own applications',
    level: 'closed',
    why: 'They run the installation itself.',
    guestLevel: 'not-in-trial',
    guestWhy:
      'These run the installation itself, on a cluster guests do not use.',
  },
  {
    key: 'image-registry',
    area: 'The image registry',
    level: 'closed',
    why: 'It holds every image built on the installation.',
    guestLevel: 'not-in-trial',
    guestWhy:
      'It holds the images of every application on the installation. Your applications\u2019 versions are on their pages.',
  },
];
