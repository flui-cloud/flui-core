import { IN_CLUSTER_API_URL } from '../../dns/utils/gateway-forward-auth-address.util';

const PUBLIC_ADDRESS_VARS = [
  'PUBLIC_API_URL',
  'FLUI_API_ENDPOINT',
  'API_BASE_URL',
  'WEBHOOK_BASE_URL',
];

/**
 * The API address an identity server posts its mail to: the public one, which
 * the signature protects, because recent ZITADEL versions refuse to call a
 * private network. The in-cluster address is left for a server beside an API
 * with no public address. None from a workstation, so a local API never
 * repoints a live identity server at itself.
 */
export function identityEmailApiUrl(
  besideTheApi: boolean,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (!env.KUBERNETES_SERVICE_HOST) return null;
  const configured = PUBLIC_ADDRESS_VARS.map((key) => env[key]?.trim()).find(
    (value) => !!value,
  );
  if (configured) return withoutTrailingSlash(configured);
  return besideTheApi ? IN_CLUSTER_API_URL : null;
}

export function withoutTrailingSlash(url: string): string {
  let end = url.length;
  while (end > 0 && url[end - 1] === '/') end--;
  return url.slice(0, end);
}
