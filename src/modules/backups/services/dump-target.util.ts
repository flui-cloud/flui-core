import { ServiceUnavailableException } from '@nestjs/common';
import type { ApplicationEntity } from '../../applications/entities/application.entity';
import type { KubernetesService } from '../../infrastructure/shared/services/kubernetes.service';
import { runningPodForDatabase } from '../../infrastructure/shared/utils/database-pod.util';
import { databaseHaServes } from '../../postgres-ha/postgres-ha.types';
import { singleInstanceSelector } from '../../postgres-ha/utils/postgres-ha-migration.core';
import type { DumpFamilySpec } from './logical-dump.util';

/** A database as it runs now: where it answers, and what its own tools need to reach it. */
export interface DumpTarget {
  kubeconfig: string;
  namespace: string;
  appId: string;
  labelSelector: string;
  container: string;
  image: string;
  env: unknown[];
  envFrom: unknown[];
  imagePullSecrets: unknown[];
  tolerations: unknown[];
  host: string;
  port: number;
  /** The server it runs on. */
  node?: string;
}

/** Whoever read on without it would be turned away with a reason that is not the real one. */
export class SignInUnknown extends ServiceUnavailableException {
  constructor() {
    super(
      'Flui could not read what it needs to sign in to this highly available database, so nothing was read. Ask again.',
    );
  }
}

/** Null when it is not running. */
export async function dumpTargetOf(
  k8s: KubernetesService,
  kubeconfig: string,
  app: ApplicationEntity,
  family: Pick<DumpFamilySpec, 'defaultPort'>,
): Promise<DumpTarget | null> {
  const ha = databaseHaServes(app.databaseHa);
  const ofApp = `flui-app-id=${app.id}`;
  // Until they serve, its new servers only follow the single one.
  const labelSelector =
    app.databaseHa && !ha ? singleInstanceSelector(ofApp) : ofApp;
  const pods = await k8s.listResourcesByLabel(
    kubeconfig,
    'Pod',
    app.k8sNamespace,
    labelSelector,
  );
  const pod = ha
    ? runningPodForDatabase(pods)
    : pods.find((p: any) => p?.status?.phase === 'Running');
  if (!pod) return null;
  const containers: any[] = pod.spec?.containers ?? [];
  const container =
    containers.find((c) => c.name === app.slug) ?? containers[0];
  const services = await k8s.listResourcesByLabel(
    kubeconfig,
    'Service',
    app.k8sNamespace,
    ofApp,
  );
  const service = app.databaseHa
    ? (services.find((s: any) => s.metadata?.name === `${app.slug}-svc`) ??
      services[0])
    : services[0];
  const port = service?.spec?.ports?.[0]?.port ?? family.defaultPort;
  const credentials = ha
    ? await singleInstanceCredentials(k8s, kubeconfig, app)
    : null;
  return {
    kubeconfig,
    namespace: app.k8sNamespace,
    appId: app.id,
    labelSelector,
    container: container.name,
    image: container.image,
    env: credentials?.env ?? container.env ?? [],
    envFrom: credentials?.envFrom ?? container.envFrom ?? [],
    imagePullSecrets: pod.spec?.imagePullSecrets ?? [],
    tolerations: pod.spec?.tolerations ?? [],
    host: service
      ? `${service.metadata.name}.${app.k8sNamespace}.svc.cluster.local`
      : pod.status.podIP,
    port,
    node: pod.spec?.nodeName,
  };
}

/**
 * A highly available database's instances carry no application credentials
 * in their env; the single instance kept at zero still does, and its users
 * and passwords are the ones the copy kept.
 */
async function singleInstanceCredentials(
  k8s: KubernetesService,
  kubeconfig: string,
  app: ApplicationEntity,
): Promise<{ env: unknown[]; envFrom: unknown[] }> {
  const sts = await k8s
    .readObject(
      kubeconfig,
      'apps/v1',
      'StatefulSet',
      app.slug,
      app.k8sNamespace,
    )
    .catch(() => {
      throw new SignInUnknown();
    });
  const containers: any[] = sts?.spec?.template?.spec?.containers ?? [];
  const container =
    containers.find((c) => c.name === app.slug) ?? containers[0];
  if (!container) throw new SignInUnknown();
  return { env: container.env ?? [], envFrom: container.envFrom ?? [] };
}
