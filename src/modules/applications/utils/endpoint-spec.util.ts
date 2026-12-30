/** The `deploy.domain` of the manifest, as the application keeps it. */
export const ENDPOINT_SPEC_METADATA_KEY = 'flui.endpoint.spec';

/** The access rules the first public address of the application is created with. */
export const ENDPOINT_GATEWAY_METADATA_KEY = 'flui.endpoint.gateway';

/** Null when what is stored cannot be read. */
export function readEndpointSpecOf<T extends object>(
  metadata: Record<string, any> | null | undefined,
): T | null {
  const raw = metadata?.[ENDPOINT_SPEC_METADATA_KEY];
  if (raw === undefined || raw === null || raw === '') return {} as T;
  if (typeof raw === 'object') return raw as T;
  try {
    return JSON.parse(String(raw)) as T;
  } catch {
    return null;
  }
}

/** Its manifest says that Flui gives it no public address. */
export const wantsNoAddress = (
  metadata: Record<string, any> | null | undefined,
): boolean => readEndpointSpecOf<{ auto?: boolean }>(metadata)?.auto === false;
