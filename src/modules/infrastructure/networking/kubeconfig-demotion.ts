/** The `server:` line of a kubeconfig: scheme, host, optional port. */
export const SERVER_LINE =
  /(\bserver:\s*https:\/\/)([^\s:/]+|\[[^\]]+\])(:\d+)?/;

/**
 * Set on a workload cluster when a person moved its API address back to the
 * public path. The promoter leaves such a cluster alone until the hold is
 * released, so an emergency demotion is not undone by the next sweep.
 */
export interface OverlayDemotion {
  at: string;
  by: string;
  from: string;
  to: string;
}

export function overlayDemotionOf(cluster: {
  metadata?: Record<string, unknown> | null;
}): OverlayDemotion | undefined {
  const hold = (cluster.metadata as { overlayDemotion?: OverlayDemotion })
    ?.overlayDemotion;
  return hold?.at ? hold : undefined;
}

/** A name every K3s certificate carries, whatever addresses it lists. */
export const API_SERVER_NAME = 'kubernetes.default.svc';

/**
 * The kubeconfig K3s writes for itself, made to work from elsewhere. Some
 * providers translate the public address outside the server, so the certificate
 * cannot list it, and give another one at every start. The certificate is
 * checked against its fixed name instead, and still has to come from the
 * cluster's own authority.
 */
export function kubeconfigAt(ownKubeconfig: string, host: string): string {
  return withServerHost(ownKubeconfig, host).replace(
    /^([ \t]*)(server:[^\n]*)$/m,
    (_line, indent: string, server: string) =>
      `${indent}${server}\n${indent}tls-server-name: ${API_SERVER_NAME}`,
  );
}

export function serverNameOf(kubeconfig: string): string | undefined {
  return /^[ \t]*tls-server-name:[ \t]*(\S+)/m.exec(kubeconfig)?.[1];
}

export function serverHostOf(kubeconfig: string): string | undefined {
  return SERVER_LINE.exec(kubeconfig)?.[2];
}

export function withServerHost(kubeconfig: string, host: string): string {
  const spelled =
    host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return kubeconfig.replace(SERVER_LINE, `$1${spelled}$3`);
}
