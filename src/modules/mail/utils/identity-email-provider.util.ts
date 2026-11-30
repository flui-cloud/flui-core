export const IDENTITY_EMAIL_DESCRIPTION = 'Flui mail';

export type IdentityEmailProviderState =
  | 'EMAIL_PROVIDER_ACTIVE'
  | 'EMAIL_PROVIDER_INACTIVE'
  | 'EMAIL_PROVIDER_STATE_UNSPECIFIED';

export interface IdentityEmailProvider {
  id: string;
  description: string;
  state: IdentityEmailProviderState;
  http: { endpoint: string; signingKey: string | null } | null;
}

/** The four calls that keep an identity server's email provider pointed at Flui. */
export interface IdentityEmailProviderAdmin {
  listEmailProviders(): Promise<IdentityEmailProvider[]>;
  addHttpEmailProvider(
    endpoint: string,
    description: string,
  ): Promise<{ id: string; signingKey: string }>;
  updateHttpEmailProvider(
    id: string,
    endpoint: string,
    description: string,
    rotateKey: boolean,
  ): Promise<{ signingKey: string | null }>;
  activateEmailProvider(id: string): Promise<void>;
}

export interface KnownEmailProvider {
  providerId: string | null;
  signingKey: string | null;
}

export interface ConvergedEmailProvider {
  providerId: string;
  signingKey: string;
}

export function toIdentityEmailProvider(
  raw: Record<string, unknown>,
): IdentityEmailProvider {
  const http = raw.http as
    | { endpoint?: string; signingKey?: string }
    | undefined;
  return {
    id: typeof raw.id === 'string' ? raw.id : '',
    description: typeof raw.description === 'string' ? raw.description : '',
    state:
      (raw.state as IdentityEmailProviderState) ??
      'EMAIL_PROVIDER_STATE_UNSPECIFIED',
    http: http
      ? { endpoint: http.endpoint ?? '', signingKey: http.signingKey || null }
      : null,
  };
}

/**
 * Finds the provider Flui made (by the id it saved, then by its description),
 * creates it when missing, repoints it when the address moved, rotates its key
 * when none is known, and activates it.
 */
export async function convergeEmailProvider(
  admin: IdentityEmailProviderAdmin,
  endpoint: string,
  known: KnownEmailProvider,
): Promise<ConvergedEmailProvider> {
  const all = await admin.listEmailProviders();
  const found =
    all.find((p) => p.id === known.providerId && p.http) ??
    all.find((p) => p.http && p.description === IDENTITY_EMAIL_DESCRIPTION) ??
    null;

  let providerId: string;
  let signingKey: string | null;
  let active = false;

  if (!found) {
    const added = await admin.addHttpEmailProvider(
      endpoint,
      IDENTITY_EMAIL_DESCRIPTION,
    );
    providerId = added.id;
    signingKey = added.signingKey;
  } else {
    providerId = found.id;
    active = found.state === 'EMAIL_PROVIDER_ACTIVE';
    signingKey = found.http?.signingKey ?? known.signingKey;
    const moved = found.http?.endpoint !== endpoint;
    if (moved || !signingKey) {
      const updated = await admin.updateHttpEmailProvider(
        providerId,
        endpoint,
        IDENTITY_EMAIL_DESCRIPTION,
        !signingKey,
      );
      signingKey = updated.signingKey ?? signingKey;
    }
  }
  if (!signingKey) {
    throw new Error('the identity provider returned no signing key');
  }
  if (!active) await admin.activateEmailProvider(providerId);
  return { providerId, signingKey };
}
