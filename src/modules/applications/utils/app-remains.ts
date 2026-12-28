import { ApplicationEntity } from '../entities/application.entity';
import { ApplicationResourceKind } from '../enums/application-resource-kind.enum';
import { isKindNotServed } from '../../infrastructure/shared/services/kubernetes.service';
import { ApplicationVolumeClaimsService } from '../services/application-volume-claims.service';
import { POOLER_OF_LABEL } from './db-pooler.core';
import { POOLER_SWEEP_KINDS } from './pooler-sweep';

export const APP_ID_LABEL = 'flui-app-id';

interface Tracked {
  kind: string;
  name: string;
  namespace: string;
}

/**
 * What of an application is still on its cluster: everything that carries its
 * labels, everything Flui recorded for it, and the volumes its stateful
 * workloads left. Throws when any of it cannot be read, so an empty answer
 * always means nothing is there.
 */
export async function appRemains(
  deps: {
    kubernetes: {
      listResourcesOrThrow(
        kubeconfig: string,
        kind: string,
        labelSelector: string,
        namespace?: string,
      ): Promise<any[]>;
      getResource(
        kubeconfig: string,
        kind: string,
        name: string,
        namespace: string,
      ): Promise<any>;
    };
    volumeClaims: Pick<ApplicationVolumeClaimsService, 'listForApplication'>;
  },
  kubeconfig: string,
  app: Pick<ApplicationEntity, 'id' | 'slug' | 'k8sNamespace'>,
  tracked: Tracked[],
  sweptKinds: readonly string[],
): Promise<string[]> {
  const left = new Set<string>();
  const byLabel = new Map<string, [string, string, string]>();
  const ask = (kind: string, namespace: string, label: string) =>
    byLabel.set(`${namespace}/${kind}/${label}`, [kind, namespace, label]);
  for (const kind of sweptKinds) ask(kind, app.k8sNamespace, APP_ID_LABEL);
  for (const r of tracked) ask(r.kind, r.namespace, APP_ID_LABEL);
  for (const kind of POOLER_SWEEP_KINDS) {
    ask(kind, app.k8sNamespace, POOLER_OF_LABEL);
  }
  for (const [kind, namespace, label] of byLabel.values()) {
    const items = await deps.kubernetes.listResourcesOrThrow(
      kubeconfig,
      kind,
      `${label}=${app.id}`,
      namespace,
    );
    for (const item of items) {
      if (item?.metadata?.name) left.add(`${kind}/${item.metadata.name}`);
    }
  }

  // What was recorded can be older than the labels, so it is asked by name.
  for (const { kind, name, namespace } of tracked) {
    if (left.has(`${kind}/${name}`)) continue;
    const item = await deps.kubernetes
      .getResource(kubeconfig, kind, name, namespace)
      .catch((err: unknown) => {
        if (isKindNotServed(err)) return null;
        throw err;
      });
    const owner = item?.metadata?.labels?.[APP_ID_LABEL];
    if (item && (!owner || owner === app.id)) left.add(`${kind}/${name}`);
  }

  const claims = await deps.volumeClaims.listForApplication(kubeconfig, app, {
    statefulSetNames: new Set(
      tracked
        .filter((r) => r.kind === ApplicationResourceKind.STATEFUL_SET)
        .map((r) => r.name),
    ),
    mustAnswer: true,
  });
  for (const claim of claims) {
    left.add(
      `${ApplicationResourceKind.PERSISTENT_VOLUME_CLAIM}/${claim.name}`,
    );
  }
  return [...left];
}
