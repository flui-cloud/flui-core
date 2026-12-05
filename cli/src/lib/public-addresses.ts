import type { ConfigStorage } from './config-storage';
/**
 * The addresses this profile reaches the installation at — its own domain once
 * the installation moved to one — and the names it was installed with only
 * when the profile knows nothing better.
 */
export function publicAddressesOf(
  storage: Pick<ConfigStorage, 'getApiUrl' | 'getDashboardUrl'>,
  nipBaseDomain: string,
): { api: string; dashboard: string } {
  const api = storage.getApiUrl()?.replace(/\/api\/v1\/?$/, '');
  return {
    api: api || `https://api.${nipBaseDomain}`,
    dashboard: storage.getDashboardUrl() || `https://app.${nipBaseDomain}`,
  };
}
