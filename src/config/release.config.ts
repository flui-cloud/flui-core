/**
 * Release manifest — single source of truth for the versions Flui pins at
 * install time. Shared by the backend (API-driven cluster creation) AND the
 * CLI (which imports it via the `src/*` path alias), so bumping a release means
 * editing this one file. The bootstrap-scripts ref can still be overridden via
 * BOOTSTRAP_SCRIPTS_URL.
 */

export interface ComponentImageTags {
  /** ghcr.io/flui-cloud/core */
  fluiApi: string;
  /** ghcr.io/flui-cloud/dashboard */
  fluiWeb: string;
  /** ghcr.io/flui-cloud/flui-authz */
  fluiAuthz: string;
}

export interface SystemComponentVersions {
  certManager: string;
  /** rancher/system-upgrade-controller, which upgrades K3s from Plans. */
  systemUpgradeController: string;
}

export interface ReleaseManifest {
  /** Platform release version, recorded on the cluster at install. */
  version: string;
  bootstrapRef: string;
  /** Pinned Docker image tags, per Flui component. */
  images: ComponentImageTags;
  /** K3s every new node of this release installs. */
  k3s: { version: string };
  /** Versions of the system components the installer puts in place. */
  systemComponents: SystemComponentVersions;
}

export const RELEASE: ReleaseManifest = {
  version: '0.18.0-rc.8',
  // A commit ref, not a tag: the manifests pinned by digest, nodes kept patched
  // with pods off the metadata service, the updated platform components,
  // cert-manager with its DNS webhooks in a module the platform update runs on
  // existing clusters through the kubectl K3s ships, the SSH sign-ins of
  // every node counted with alerts on them, K3s started with memory and
  // threads kept for the system and itself, the node status in a folder
  // node_exporter can read on own servers, and an alert on a node that keeps
  // failing image downloads, a final marker the CLI waits for before it calls
  // an installation ready, new servers that keep their pods apart over IPv6 from
  // the first boot, a sign-in page where nobody can register on their own,
  // workers that join with a token of their own instead of the server's,
  // Loki and vmagent without a line for each query and each repeated target,
  // kube-state-metrics that asks only for objects it can read, a restart of
  // a container counted once when kube-state-metrics is replaced, the databases
  // of Flui on the disk of its server, K3s cleaning its memory more often on
  // small servers, and new servers that start with name servers they can change.
  bootstrapRef: 'a99f034',
  images: {
    // Release tags: the tag build is what makes an image exist under the
    // release's own name. Both repositories are tagged `v0.18.0-rc.8`, so a
    // rollout never waits on a pull that cannot succeed.
    fluiApi: '0.18.0-rc.8',
    fluiWeb: '0.18.0-rc.8',
    // Pinned by its own version, not the platform's: 0.8.x is the sign-in
    // relay that asks the API and serves the trial notice page, which this
    // API's gateway and sandbox installs expect.
    fluiAuthz: '0.8.5',
  },
  k3s: { version: 'v1.35.11+k3s1' },
  systemComponents: {
    certManager: 'v1.21.3',
    systemUpgradeController: 'v0.21.1',
  },
};

/** GHCR repository → the component slot that pins its tag in this release. */
const COMPONENT_REPOSITORIES: Record<string, keyof ComponentImageTags> = {
  'flui-cloud/core': 'fluiApi',
  'flui-cloud/dashboard': 'fluiWeb',
  'flui-cloud/flui-authz': 'fluiAuthz',
};

/**
 * The tag this release pins for a GHCR repository, or null when the repository
 * is not a Flui component. Lets a version listing keep the pinned build visible
 * even when it is a bare commit SHA that would otherwise age out of the
 * per-commit history window.
 */
export function pinnedTagForRepository(repository: string): string | null {
  const slot = COMPONENT_REPOSITORIES[repository];
  return slot ? RELEASE.images[slot] : null;
}

const LATEST_BOOTSTRAP_REF = 'master';
const LATEST_IMAGE_TAGS: ComponentImageTags = {
  fluiApi: 'latest',
  fluiWeb: 'latest',
  fluiAuthz: 'latest',
};

/** Bootstrap-scripts git ref to install from. `useLatest` → `master`. */
export function resolveBootstrapRef(useLatest: boolean): string {
  return useLatest ? LATEST_BOOTSTRAP_REF : RELEASE.bootstrapRef;
}

/**
 * Knowledge sources the assistant KB is built from — pinned to a ref so the KB tracks the
 * release train (reproducible builds) instead of vendoring committed doc copies. `kb:sync`
 * fetches these public repos at the pinned ref; a local checkout can override via
 * FLUI_DOCS_DIR / FLUI_SPEC_DIR. flui-docs has no tags yet, so docsRef pins a commit.
 */
export interface KnowledgeSources {
  docsRepo: string;
  docsRef: string;
  specRepo: string;
  specRef: string;
}

export const KNOWLEDGE_SOURCES: KnowledgeSources = {
  docsRepo: 'dawit-io/flui-docs',
  docsRef: '788455337810c509f87e05cd1380f188599521e3',
  specRepo: 'flui-cloud/flui-spec',
  specRef: 'v0.14.0',
};

/** Docker image tags to deploy. `useLatest` → all `latest`. */
export function resolveImageTags(useLatest: boolean): ComponentImageTags {
  return useLatest ? { ...LATEST_IMAGE_TAGS } : { ...RELEASE.images };
}
