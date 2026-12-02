export const NODE_ARGS_ANNOTATION = 'k3s.io/node-args';

/**
 * Whether a K3s server was started with secret encryption at rest, read from
 * the arguments K3s records on its node. Every server of a cluster must agree,
 * so a server that joins takes the flag from one that is already there.
 */
export function encryptsSecrets(nodeArgs: string | undefined): boolean {
  if (!nodeArgs) return false;
  let args: unknown;
  try {
    args = JSON.parse(nodeArgs);
  } catch {
    return false;
  }
  if (!Array.isArray(args)) return false;
  return args.some(
    (arg, i) =>
      arg === '--secrets-encryption=true' ||
      (arg === '--secrets-encryption' && args[i + 1] !== 'false'),
  );
}
