const SERVER_LINE = /server:\s*https?:\/\/[^\s]+/g;

/**
 * Rewrites the server of a kubeconfig for an API run on a developer's machine,
 * which reaches clusters through local tunnels.
 *
 * `KUBECONFIG_SERVER_OVERRIDE` sends every server, or only those containing
 * `KUBECONFIG_SERVER_OVERRIDE_MATCH`, to one address. `KUBECONFIG_SERVER_OVERRIDES`
 * (`match=url,match=url`) sends each server to the address of the first match
 * it contains, so a control cluster and a workload cluster can each use their
 * own tunnel. Without either, the kubeconfig is returned as it is.
 */
export function overrideKubeconfigServer(
  kubeconfig: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const routes = (env.KUBECONFIG_SERVER_OVERRIDES ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.includes('='))
    .map((entry) => {
      const at = entry.indexOf('=');
      return { match: entry.slice(0, at), url: entry.slice(at + 1) };
    })
    .filter((r) => r.match && r.url);
  const single = env.KUBECONFIG_SERVER_OVERRIDE;
  if (!routes.length && !single) return kubeconfig;
  const match = env.KUBECONFIG_SERVER_OVERRIDE_MATCH;
  return kubeconfig.replaceAll(SERVER_LINE, (line) => {
    const route = routes.find((r) => line.includes(r.match));
    if (route) return `server: ${route.url}`;
    if (single && (!match || line.includes(match))) return `server: ${single}`;
    return line;
  });
}
