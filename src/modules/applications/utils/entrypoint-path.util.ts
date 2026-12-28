/**
 * The path an application opens on. It is joined to a host name, so anything
 * else than a path (`@other.example/`, `.other.example/`) would change the host.
 */
export function entrypointPathOf(
  metadata: Record<string, unknown> | null | undefined,
): string {
  const path = metadata?.entrypointPath;
  return typeof path === 'string' && /^\/(?!\/)/.test(path) ? path : '/';
}
