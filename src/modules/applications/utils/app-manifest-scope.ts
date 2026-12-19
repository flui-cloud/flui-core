import { loadAll } from 'js-yaml';
import { ApplicationResourceKind } from '../enums/application-resource-kind.enum';
import {
  APP_DATA_PRIORITY_CLASS,
  APP_DATA_PRIORITY_MANIFEST,
} from './app-data-priority';

/** What an application's own manifests may create: namespaced kinds only. */
export const APP_SCOPED_KINDS: ReadonlySet<string> = new Set([
  ApplicationResourceKind.DEPLOYMENT,
  ApplicationResourceKind.STATEFUL_SET,
  ApplicationResourceKind.DAEMON_SET,
  ApplicationResourceKind.SERVICE,
  ApplicationResourceKind.INGRESS,
  ApplicationResourceKind.INGRESS_ROUTE,
  ApplicationResourceKind.CONFIG_MAP,
  ApplicationResourceKind.SECRET,
  ApplicationResourceKind.PERSISTENT_VOLUME_CLAIM,
  ApplicationResourceKind.HORIZONTAL_POD_AUTOSCALER,
  ApplicationResourceKind.SCALED_OBJECT,
  ApplicationResourceKind.CERTIFICATE,
  ApplicationResourceKind.JOB,
  ApplicationResourceKind.CRON_JOB,
]);

interface ManifestDocument {
  kind?: unknown;
  metadata?: { namespace?: unknown; name?: unknown };
}

/**
 * Why a manifest rendered for an application cannot be applied, or null when
 * every document stays inside the application's namespace and is one of the
 * kinds an application owns. Applied with the cluster's admin credentials, so
 * anything else is refused whatever produced it.
 */
export function appManifestRefusal(
  documents: unknown[],
  namespace: string,
): string | null {
  const present = documents.filter(
    (doc): doc is ManifestDocument =>
      !!doc && typeof doc === 'object' && Object.keys(doc).length > 0,
  );
  if (!present.length) return 'the manifest is empty';
  for (const doc of present) {
    const kind = typeof doc.kind === 'string' ? doc.kind : '(none)';
    if (!APP_SCOPED_KINDS.has(kind)) {
      return `an application cannot create a ${kind}`;
    }
    if (doc.metadata?.namespace !== namespace) {
      const name =
        typeof doc.metadata?.name === 'string' ? doc.metadata.name : '';
      return `${kind} ${name} is not in the application's namespace`;
    }
  }
  return null;
}

function asksForDataPriority(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some(asksForDataPriority);
  return Object.entries(value).some(([key, inner]) =>
    key === 'priorityClassName'
      ? inner === APP_DATA_PRIORITY_CLASS
      : asksForDataPriority(inner),
  );
}

/**
 * Applies an application's manifest only after `appManifestRefusal` lets every
 * document through. A pod that names a priority class the cluster lacks is
 * refused, so the one Flui gives components with data goes first, on whatever
 * cluster the manifest lands: a deploy, a move to another cluster, a repair.
 */
export async function applyAppManifest(
  kubernetes: {
    applyManifest(
      kubeconfig: string,
      yaml: string,
      options?: { pruneDroppedFields?: boolean },
    ): Promise<unknown>;
  },
  kubeconfig: string,
  yaml: string,
  namespace: string,
): Promise<void> {
  const documents = loadAll(yaml);
  const refused = appManifestRefusal(documents, namespace);
  if (refused) {
    throw new Error(`Refused to apply the application's manifest: ${refused}`);
  }
  if (asksForDataPriority(documents)) {
    await kubernetes.applyManifest(kubeconfig, APP_DATA_PRIORITY_MANIFEST);
  }
  await kubernetes.applyManifest(kubeconfig, yaml, {
    pruneDroppedFields: true,
  });
}
